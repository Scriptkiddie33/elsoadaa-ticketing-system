const express = require('express');
const fs = require('fs');
const path = require('path');
const admin = require('firebase-admin');
const firebaseAdminPkg = require('firebase-admin');
const admin = firebaseAdminPkg.default || firebaseAdminPkg;

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const DATA_FILE = path.join(__dirname, 'tickets.json');
const COLLECTION_NAME = 'tickets';

const ALLOWED_MODULES = ['MenaPay', 'MenaHR', 'MenaMe', 'MenaTA'];
const ALLOWED_PRIORITIES = ['Low', 'Medium', 'High'];
const ALLOWED_STATUSES = ['New', 'In Progress', 'Resolved'];
const ENGLISH_NAME_REGEX = /^[A-Za-z][A-Za-z\s.'-]{1,79}$/;
const ALLOWED_IMAGE_PREFIX_REGEX = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/i;
const MAX_SCREENSHOT_CHARS = 2_800_000; // ~2 MB after base64 encoding

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let firestoreDb = null;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  firestoreDb = admin.firestore();
}

function isValidEnglishName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!ENGLISH_NAME_REGEX.test(trimmed)) return false;
  if (/[\u0600-\u06FF]/.test(trimmed)) return false;
  return true;
}

function sanitizeScreenshot(screenshot) {
  if (!screenshot || typeof screenshot !== 'string') return '';
  const trimmed = screenshot.trim();
  if (!trimmed) return '';
  if (trimmed.length > MAX_SCREENSHOT_CHARS) {
    return { error: 'Screenshot file size must not exceed 2 MB.' };
  }
  if (!ALLOWED_IMAGE_PREFIX_REGEX.test(trimmed)) {
    return { error: 'Only PNG, JPG, JPEG, or WEBP screenshots are allowed.' };
  }
  return { value: trimmed };
}

function isAdminRequest(req) {
  const token = req.headers['x-admin-password'];
  return typeof token === 'string' && token === ADMIN_PASSWORD;
}

function requireAdmin(req, res, next) {
  if (!isAdminRequest(req)) {
    return res.status(401).json({ error: 'Unauthorized: Admin access required.' });
  }
  next();
}

function todayDateOnly() {
  return new Date().toISOString().slice(0, 10);
}

function loadLocalTickets() {
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, JSON.stringify([], null, 2), 'utf8');
    return [];
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    fs.writeFileSync(DATA_FILE, JSON.stringify([], null, 2), 'utf8');
    return [];
  }
}

function saveLocalTickets(tickets) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(tickets, null, 2), 'utf8');
}

async function getAllTickets() {
  if (!firestoreDb) return loadLocalTickets();
  const snap = await firestoreDb.collection(COLLECTION_NAME).get();
  return snap.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
}

async function upsertTicket(ticket) {
  if (!firestoreDb) {
    const tickets = loadLocalTickets();
    const idx = tickets.findIndex((t) => t.id === ticket.id);
    if (idx >= 0) tickets[idx] = ticket;
    else tickets.push(ticket);
    saveLocalTickets(tickets);
    return;
  }
  await firestoreDb.collection(COLLECTION_NAME).doc(ticket.id).set(ticket);
}

async function clearAllStoredTickets() {
  if (!firestoreDb) {
    saveLocalTickets([]);
    return;
  }
  const snap = await firestoreDb.collection(COLLECTION_NAME).get();
  const batch = firestoreDb.batch();
  snap.docs.forEach((doc) => batch.delete(doc.ref));
  await batch.commit();
}

function buildStats(tickets) {
  const total = tickets.length;
  const resolved = tickets.filter((t) => t.status === 'Resolved').length;
  const inProgress = tickets.filter((t) => t.status === 'In Progress').length;
  const openTickets = tickets.filter((t) => t.status !== 'Resolved').length;
  const resolutionRate = total > 0 ? Math.round((resolved / total) * 100) : 0;

  const byModule = ALLOWED_MODULES.reduce((acc, mod) => {
    acc[mod] = tickets.filter((t) => t.moduleName === mod).length;
    return acc;
  }, {});

  return {
    total,
    openTickets,
    inProgress,
    resolved,
    resolutionRate,
    byModule
  };
}

app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;
  if (password !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: 'Invalid admin password.' });
  }
  res.json({ ok: true });
});

app.get('/api/tickets', async (req, res) => {
  try {
    const { moduleName = 'ALL', status = 'ALL' } = req.query;
    const allTickets = await getAllTickets();
    const stats = buildStats(allTickets);
    const adminUser = isAdminRequest(req);

    const filtered = allTickets
      .filter((t) => (moduleName === 'ALL' ? true : t.moduleName === moduleName))
      .filter((t) => (status === 'ALL' ? true : t.status === status))
      .map((t) => ({
        ...t,
        priority: t.priority || 'Medium',
        adminComment: t.adminComment || '',
        screenshot: t.screenshot || '',
        createdAt: (t.createdAt || '').slice(0, 10),
        resolvedAt: (t.resolvedAt || '').slice(0, 10)
      }))
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));

    res.json({ stats, tickets: filtered, isAdmin: adminUser });
  } catch (err) {
    res.status(500).json({ error: 'Failed to load tickets.' });
  }
});

app.post('/api/tickets', async (req, res) => {
  try {
    const { employeeName, moduleName, title, description, screenshot } = req.body;

    if (!isValidEnglishName(employeeName)) {
      return res.status(400).json({
        error: 'Employee name is required and must be in English letters only.'
      });
    }

    if (!ALLOWED_MODULES.includes(moduleName)) {
      return res.status(400).json({
        error: 'Please select a valid module (MenaPay, MenaHR, MenaMe, MenaTA).'
      });
    }

    if (!title || !title.trim()) {
      return res.status(400).json({
        error: 'Issue title is required.'
      });
    }

    const imgCheck = sanitizeScreenshot(screenshot);
    if (imgCheck.error) {
      return res.status(400).json({ error: imgCheck.error });
    }

    const tickets = await getAllTickets();
    const maxNum = tickets.reduce((max, t) => {
      const match = String(t.id || '').match(/TCK-(\d+)/);
      const num = match ? Number(match[1]) : 1000;
      return num > max ? num : max;
    }, 1000);

    const newTicket = {
      id: `TCK-${maxNum + 1}`,
      employeeName: employeeName.trim(),
      moduleName,
      title: title.trim(),
      priority: 'Medium',
      status: 'New',
      description: (description || '').trim(),
      screenshot: imgCheck.value || '',
      adminComment: '',
      createdAt: todayDateOnly(),
      resolvedAt: ''
    };

    await upsertTicket(newTicket);
    const updatedTickets = await getAllTickets();

    res.status(201).json({ ticket: newTicket, stats: buildStats(updatedTickets) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to create ticket.' });
  }
});

app.patch('/api/tickets/:id/priority', requireAdmin, async (req, res) => {
  try {
    const { priority } = req.body;
    if (!ALLOWED_PRIORITIES.includes(priority)) {
      return res.status(400).json({ error: 'Invalid priority value.' });
    }

    const tickets = await getAllTickets();
    const target = tickets.find((t) => t.id === req.params.id);
    if (!target) {
      return res.status(404).json({ error: 'Ticket not found.' });
    }

    target.priority = priority;
    await upsertTicket(target);
    const updatedTickets = await getAllTickets();

    res.json({ ticket: target, stats: buildStats(updatedTickets) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update priority.' });
  }
});

app.patch('/api/tickets/:id/status', requireAdmin, async (req, res) => {
  try {
    const { status } = req.body;
    if (!ALLOWED_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status value.' });
    }

    const tickets = await getAllTickets();
    const target = tickets.find((t) => t.id === req.params.id);
    if (!target) {
      return res.status(404).json({ error: 'Ticket not found.' });
    }

    target.status = status;
    if (status === 'Resolved' && !target.resolvedAt) {
      target.resolvedAt = todayDateOnly();
    } else if (status !== 'Resolved') {
      target.resolvedAt = '';
    }

    await upsertTicket(target);
    const updatedTickets = await getAllTickets();

    res.json({ ticket: target, stats: buildStats(updatedTickets) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update status.' });
  }
});

app.patch('/api/tickets/:id/admin-update', requireAdmin, async (req, res) => {
  try {
    const { adminComment, resolvedAt } = req.body;

    const tickets = await getAllTickets();
    const target = tickets.find((t) => t.id === req.params.id);
    if (!target) {
      return res.status(404).json({ error: 'Ticket not found.' });
    }

    if (typeof adminComment === 'string') {
      target.adminComment = adminComment.trim();
    }

    if (typeof resolvedAt === 'string') {
      const cleanDate = resolvedAt.trim();
      if (cleanDate !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
        return res.status(400).json({ error: 'Resolved date must be YYYY-MM-DD.' });
      }
      target.resolvedAt = cleanDate;
      if (cleanDate && target.status !== 'Resolved') {
        target.status = 'Resolved';
      }
    }

    await upsertTicket(target);
    const updatedTickets = await getAllTickets();

    res.json({ ticket: target, stats: buildStats(updatedTickets) });
  } catch (err) {
    res.status(500).json({ error: 'Failed to save admin updates.' });
  }
});

app.delete('/api/tickets', requireAdmin, async (req, res) => {
  try {
    await clearAllStoredTickets();
    res.json({ ok: true, stats: buildStats([]), tickets: [] });
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear tickets.' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
