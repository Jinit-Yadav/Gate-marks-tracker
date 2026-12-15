// testRoutes.js — GATE test records (MongoDB) + answer-sheet PDFs (Google Drive)
// Setup:  npm i multer googleapis
// In server.js (before the 404 handler):  app.use('/api', require('./testRoutes'));
const express = require('express');
const mongoose = require('mongoose');
const multer = require('multer');
const { google } = require('googleapis');
const { Readable } = require('stream');

const router = express.Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });

// ---------- Google Drive (OAuth with YOUR account, so files use your own storage) ----------
// Env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN (scope: drive.file)
// Optional: DRIVE_ROOT_FOLDER_ID (otherwise a "GATE Test Papers" folder is created)
const oauth = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  'https://developers.google.com/oauthplayground'
);
oauth.setCredentials({ refresh_token: process.env.GOOGLE_REFRESH_TOKEN });
const drive = google.drive({ version: 'v3', auth: oauth });

const esc = s => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const clean = s => String(s || '').replace(/[\/\\<>:"|?*]/g, '-').trim().slice(0, 80);

async function ensureFolder(name, parent) {
  const q = `name='${esc(name)}' and mimeType='application/vnd.google-apps.folder' and trashed=false` +
            (parent ? ` and '${parent}' in parents` : '');
  const r = await drive.files.list({ q, fields: 'files(id)', spaces: 'drive' });
  if (r.data.files.length) return r.data.files[0].id;
  const c = await drive.files.create({
    requestBody: { name, mimeType: 'application/vnd.google-apps.folder', parents: parent ? [parent] : undefined },
    fields: 'id'
  });
  return c.data.id;
}

let rootId = process.env.DRIVE_ROOT_FOLDER_ID || null;
async function uploadPdf(file, userId, folder) {
  if (!rootId) rootId = await ensureFolder('GATE Test Papers');
  const userFolder = await ensureFolder(clean(userId) || 'default', rootId);   // folder per user
  const targetId = await ensureFolder(clean(folder) || 'General', userFolder); // folder of your choice
  const r = await drive.files.create({
    requestBody: { name: file.originalname, parents: [targetId] },
    media: { mimeType: 'application/pdf', body: Readable.from(file.buffer) },
    fields: 'id'
  });
  return { fileId: r.data.id, fileName: file.originalname, folder: clean(folder) || 'General' };
}

// ---------- Schema ----------
const testSchema = new mongoose.Schema({
  userId: { type: String, index: true, default: 'default_user' },
  name: { type: String, required: true },
  date: { type: Date, default: Date.now },
  type: { type: String, default: 'Mock' },        // Mock / Subject / Topic / PYQ
  subject: { type: String, default: 'Full Syllabus' },
  totalMarks: Number, positiveMarks: Number, negativeMarks: Number, obtained: Number,
  correct: Number, incorrect: Number, unattempted: Number,
  timeTaken: Number, duration: Number, notes: String,
  pdf: { fileId: String, fileName: String, folder: String },
  createdAt: { type: Date, default: Date.now }
});
const TestRecord = mongoose.models.TestRecord || mongoose.model('TestRecord', testSchema);

const n = v => Number(v) || 0;
function fromBody(b) {
  const d = {
    name: b.name, type: b.type || 'Mock', subject: b.subject || 'Full Syllabus', notes: b.notes || '',
    totalMarks: n(b.totalMarks), positiveMarks: n(b.positiveMarks), negativeMarks: Math.abs(n(b.negativeMarks)),
    correct: n(b.correct), incorrect: n(b.incorrect), unattempted: n(b.unattempted),
    timeTaken: n(b.timeTaken), duration: n(b.duration)
  };
  if (b.date) d.date = new Date(b.date);
  d.obtained = d.positiveMarks - d.negativeMarks;
  return d;
}

// ---------- Routes ----------
router.get('/tests', async (req, res) => {
  try { res.json(await TestRecord.find({ userId: req.query.userId || 'default_user' }).sort({ date: 1 })); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/tests', upload.single('pdf'), async (req, res) => {
  try {
    const userId = req.body.userId || 'default_user';
    const doc = new TestRecord({ ...fromBody(req.body), userId });
    if (!doc.name) return res.status(400).json({ error: 'name required' });
    if (req.file) doc.pdf = await uploadPdf(req.file, userId, req.body.folder);
    await doc.save();
    res.status(201).json(doc);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

// Attach / replace PDF (or edit fields)
router.put('/tests/:id', upload.single('pdf'), async (req, res) => {
  try {
    const doc = await TestRecord.findById(req.params.id);
    if (!doc) return res.status(404).json({ error: 'Not found' });
    if (req.body.name) Object.assign(doc, fromBody(req.body));
    if (req.file) {
      if (doc.pdf?.fileId) await drive.files.delete({ fileId: doc.pdf.fileId }).catch(() => {});
      doc.pdf = await uploadPdf(req.file, doc.userId, req.body.folder || doc.pdf?.folder);
    }
    await doc.save();
    res.json(doc);
  } catch (e) { console.error(e); res.status(500).json({ error: e.message }); }
});

router.delete('/tests/:id', async (req, res) => {
  try {
    const doc = await TestRecord.findByIdAndDelete(req.params.id);
    if (doc?.pdf?.fileId) await drive.files.delete({ fileId: doc.pdf.fileId }).catch(() => {});
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Stream the PDF through the backend: Drive file stays private, you can still view it anywhere
router.get('/tests/:id/pdf', async (req, res) => {
  try {
    const doc = await TestRecord.findById(req.params.id);
    if (!doc?.pdf?.fileId) return res.status(404).json({ error: 'No PDF attached' });
    const r = await drive.files.get({ fileId: doc.pdf.fileId, alt: 'media' }, { responseType: 'stream' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(doc.pdf.fileName || 'test.pdf')}"`);
    r.data.pipe(res);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
