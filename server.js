const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const app = express();
app.use(express.json());
app.use(express.static('public'));

// ── 文件上传配置 ──────────────────────────────────
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(UPLOADS_DIR, 'project_' + req.params.pid);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    // 时间戳 + 随机数 + 扩展名，避免编码问题
    const ext = path.extname(file.originalname);
    const safeName = Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext;
    cb(null, safeName);
  }
});
const upload = multer({ storage, limits: { fileSize: 20 * 1024 * 1024, files: 8 } });

// 提供上传文件的访问
app.use('/uploads', express.static(UPLOADS_DIR));

// ── JSON 文件数据库 ──────────────────────────────
const DB_FILE = path.join(__dirname, 'data.json');

function loadDB() {
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { projects: [], members: [], tasks: [], checkins: [], reviews: [], idCounter: 0 };
  }
}

function saveDB(db) { fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2)); }

let db = loadDB();
function persist() { saveDB(db); }
function nextId() { db.idCounter++; persist(); return db.idCounter; }
function now() { return new Date().toISOString(); }

// ── 辅助 ─────────────────────────────────────────
function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return code;
}

// ── API：项目 ─────────────────────────────────────
app.post('/api/projects', (req, res) => {
  const { name, description, creatorName } = req.body;
  if (!name || !creatorName) return res.status(400).json({ error: '项目名称和创建者名字不能为空' });

  const inviteCode = generateCode();
  const memberId = nextId();
  const project = { id: nextId(), name, description: description || '', invite_code: inviteCode, creator_id: memberId, status: 'active', created_at: now() };
  db.projects.push(project);

  const member = { id: memberId, project_id: project.id, name: creatorName, created_at: now() };
  db.members.push(member);

  persist();
  res.json({ id: project.id, inviteCode });
});

app.get('/api/projects/code/:code', (req, res) => {
  const project = db.projects.find(p => p.invite_code === req.params.code);
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const members = db.members.filter(m => m.project_id === project.id);
  res.json({ ...project, members });
});

app.post('/api/projects/:id/join', (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).json({ error: '名字不能为空' });
  const project = db.projects.find(p => p.id === parseInt(req.params.id));
  if (!project) return res.status(404).json({ error: '项目不存在' });
  const exists = db.members.some(m => m.project_id === project.id && m.name === name);
  if (exists) return res.status(400).json({ error: '该项目中已存在同名成员，请换一个名字' });

  const member = { id: nextId(), project_id: project.id, name, created_at: now() };
  db.members.push(member);
  persist();
  res.json({ id: member.id, name });
});

// ── API：任务 ─────────────────────────────────────
app.get('/api/projects/:id/tasks', (req, res) => {
  const pid = parseInt(req.params.id);
  const tasks = db.tasks
    .filter(t => t.project_id === pid)
    .map(t => {
      const assignee = db.members.find(m => m.id === t.assigned_to);
      return {
        ...t,
        assignee_name: assignee ? assignee.name : null,
        reassign_history: t.reassign_history || [],
        display_status: t.status
      };
    })
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json(tasks);
});

app.post('/api/projects/:id/tasks', (req, res) => {
  const { title, description, assigned_to, due_date } = req.body;
  if (!title) return res.status(400).json({ error: '任务标题不能为空' });

  const task = {
    id: nextId(), project_id: parseInt(req.params.id),
    title, description: description || '',
    assigned_to: assigned_to || null,
    status: 'todo', due_date: due_date || null,
    accepted: false, accepted_by: null, accepted_at: null,
    reassign_history: [],
    created_at: now()
  };
  db.tasks.push(task);
  persist();
  res.json({ id: task.id });
});

app.patch('/api/tasks/:id', (req, res) => {
  const task = db.tasks.find(t => t.id === parseInt(req.params.id));
  if (!task) return res.status(404).json({ error: '任务不存在' });
  if (req.body.status !== undefined) task.status = req.body.status;
  if (req.body.assigned_to !== undefined) task.assigned_to = req.body.assigned_to;
  persist();
  res.json({ success: true });
});

app.delete('/api/tasks/:id', (req, res) => {
  const idx = db.tasks.findIndex(t => t.id === parseInt(req.params.id));
  if (idx !== -1) db.tasks.splice(idx, 1);
  persist();
  res.json({ success: true });
});

// ── API：标记完成（含附件上传）───────────────────
app.post('/api/projects/:pid/tasks/:tid/submit', upload.array('files', 8), (req, res) => {
  const task = db.tasks.find(t => t.id === parseInt(req.params.tid));
  if (!task) return res.status(404).json({ error: '任务不存在' });

  const { note } = req.body;
  const files = (req.files || []).map(f => ({
    originalName: f.originalname,
    storedName: f.filename,
    path: '/uploads/project_' + task.project_id + '/' + f.filename,
    size: f.size,
    uploadedAt: now()
  }));

  const existingAttachments = task.attachments || [];
  task.attachments = [...existingAttachments, ...files];
  task.submit_note = note || '';
  task.submitted_at = now();
  task.status = 'done';
  persist();

  res.json({ success: true, task });
});

// ── API：删除附件 ────────────────────────────────
app.delete('/api/tasks/:id/attachments/:idx', (req, res) => {
  const task = db.tasks.find(t => t.id === parseInt(req.params.id));
  if (!task) return res.status(404).json({ error: '任务不存在' });

  const idx = parseInt(req.params.idx);
  const attachments = task.attachments || [];
  if (idx < 0 || idx >= attachments.length) return res.status(400).json({ error: '附件不存在' });

  const removed = attachments[idx];
  // 删除物理文件
  const filePath = path.join(UPLOADS_DIR, 'project_' + task.project_id, removed.storedName);
  try { fs.unlinkSync(filePath); } catch {}

  attachments.splice(idx, 1);
  task.attachments = attachments;
  persist();
  res.json({ success: true });
});

// ── API：任务转交 ─────────────────────────────────
app.post('/api/tasks/:id/reassign', (req, res) => {
  const task = db.tasks.find(t => t.id === parseInt(req.params.id));
  if (!task) return res.status(404).json({ error: '任务不存在' });
  const { from_id, to_id, reason } = req.body;
  if (!from_id || !to_id) return res.status(400).json({ error: '请提供转出和转入人' });

  const history = task.reassign_history || [];
  history.push({ from: from_id, to: to_id, reason: reason || '', at: now() });
  task.reassign_history = history;
  task.assigned_to = to_id;
  task.status = 'todo';  // 交接后重置状态
  task.accepted = false;
  task.accepted_by = null;
  task.accepted_at = null;
  persist();
  res.json({ success: true, task });
});

// ── API：打卡 ─────────────────────────────────────
app.get('/api/projects/:id/checkins', (req, res) => {
  const pid = parseInt(req.params.id);
  const checkins = db.checkins
    .filter(c => c.project_id === pid)
    .map(c => {
      const member = db.members.find(m => m.id === c.member_id);
      return { ...c, member_name: member ? member.name : '未知' };
    })
    .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  res.json(checkins);
});

app.post('/api/projects/:id/checkins', (req, res) => {
  const { member_id, content, effort } = req.body;
  if (!member_id || !content) return res.status(400).json({ error: '请填写完整信息' });

  const checkin = {
    id: nextId(), project_id: parseInt(req.params.id),
    member_id, content,
    effort: effort || 'medium',
    created_at: now()
  };
  db.checkins.push(checkin);
  persist();
  res.json({ id: checkin.id });
});

// ── API：互评 ─────────────────────────────────────
app.get('/api/projects/:id/reviews', (req, res) => {
  const pid = parseInt(req.params.id);
  const reviews = db.reviews
    .filter(r => r.project_id === pid)
    .map(r => {
      const reviewer = db.members.find(m => m.id === r.reviewer_id);
      const target = db.members.find(m => m.id === r.target_id);
      return { ...r, reviewer_name: reviewer?.name, target_name: target?.name };
    });
  res.json(reviews);
});

app.post('/api/projects/:id/reviews', (req, res) => {
  const { reviewer_id, target_id, score, comment } = req.body;
  if (!reviewer_id || !target_id || !score) return res.status(400).json({ error: '请填写完整评分' });

  const existing = db.reviews.findIndex(r =>
    r.project_id === parseInt(req.params.id) && r.reviewer_id === reviewer_id && r.target_id === target_id
  );
  if (existing !== -1) db.reviews.splice(existing, 1);

  db.reviews.push({
    id: nextId(), project_id: parseInt(req.params.id),
    reviewer_id, target_id, score, comment: comment || '',
    created_at: now()
  });
  persist();
  res.json({ success: true });
});

// ── API：贡献报告（支持自定义权重） ──────────────
app.post('/api/projects/:id/report', (req, res) => {
  const { taskWeight, checkinWeight, reviewWeight, timeWeight } = req.body;

  // 默认权重：只有验收通过的任务才算完成
  const tw = taskWeight !== undefined ? taskWeight : 35;
  const cw = checkinWeight !== undefined ? checkinWeight : 20;
  const rw = reviewWeight !== undefined ? reviewWeight : 30;
  const hw = timeWeight !== undefined ? timeWeight : 15;

  buildReport(req.params.id, tw, cw, rw, hw, res);
});

app.get('/api/projects/:id/report', (req, res) => {
  buildReport(req.params.id, 35, 20, 30, 15, res);
});

function buildReport(projectId, tw, cw, rw, hw, res) {
  const pid = parseInt(projectId);
  const members = db.members.filter(m => m.project_id === pid);
  const tasks = db.tasks.filter(t => t.project_id === pid);
  const checkins = db.checkins.filter(c => c.project_id === pid);
  const reviews = db.reviews.filter(r => r.project_id === pid);

  const report = members.map(member => {
    // 任务完成率 — 只计算验收通过(verified)的任务
    const memberTasks = tasks.filter(t => t.assigned_to === member.id);
    const doneTasks = memberTasks.filter(t => t.status === 'done');
    const taskScore = memberTasks.length > 0 ? (doneTasks.length / memberTasks.length) * tw : 0;

    // 被动转交减分：被转出的任务算"未完成"
    const reassignedOut = memberTasks.filter(t => {
      const hist = t.reassign_history || [];
      return hist.some(h => h.from === member.id);
    }).length;
    const effectiveDone = Math.max(0, doneTasks.length - reassignedOut);
    const effectiveTaskScore = memberTasks.length > 0 ? (effectiveDone / memberTasks.length) * tw : 0;

    // 打卡天数
    const memberCheckins = checkins.filter(c => c.member_id === member.id);
    const uniqueDays = new Set(memberCheckins.map(c => c.created_at?.split('T')[0])).size;
    const checkinScore = Math.min(uniqueDays / 7, 1) * cw;

    // 互评均分
    const memberReviews = reviews.filter(r => r.target_id === member.id);
    const avgReview = memberReviews.length > 0
      ? memberReviews.reduce((sum, r) => sum + r.score, 0) / memberReviews.length : 0;
    const reviewScore = (avgReview / 10) * rw;

    // 投入精力（新：用 effort 档位换算）
    const effortMap = { light: 1, medium: 2, heavy: 3, core: 4 };
    const totalEffort = memberCheckins.reduce((sum, c) => sum + (effortMap[c.effort] || 2), 0);
    const maxEffort = Math.max(...members.map(m =>
      checkins.filter(c => c.member_id === m.id).reduce((s, c) => s + (effortMap[c.effort] || 2), 0)
    ), 1);
    const timeScore = maxEffort > 0 ? (totalEffort / maxEffort) * hw : 0;

    const totalScore = Math.round(effectiveTaskScore + checkinScore + reviewScore + timeScore);

    return {
      member_id: member.id, member_name: member.name,
      completed_tasks: doneTasks.length,
      total_tasks: memberTasks.length,
      reassigned_out: reassignedOut,
      checkin_days: uniqueDays,
      total_effort: totalEffort,
      avg_review: avgReview.toFixed(1),
      score: Math.max(0, totalScore),
      breakdown: {
        task: Math.round(effectiveTaskScore),
        checkin: Math.round(checkinScore),
        review: Math.round(reviewScore),
        time: Math.round(timeScore)
      },
      weights_used: { task: tw, checkin: cw, review: rw, time: hw }
    };
  });

  report.sort((a, b) => b.score - a.score);
  res.json(report);
}

// ── API：裁判全景视图 ────────────────────────────
app.get('/api/projects/:id/judge-view', (req, res) => {
  const pid = parseInt(req.params.id);
  const members = db.members.filter(m => m.project_id === pid);
  const tasks = db.tasks.filter(t => t.project_id === pid).map(t => {
    const assignee = db.members.find(m => m.id === t.assigned_to);
    const acceptor = t.accepted_by ? db.members.find(m => m.id === t.accepted_by) : null;
    return { ...t, assignee_name: assignee?.name, acceptor_name: acceptor?.name };
  });
  const checkins = db.checkins.filter(c => c.project_id === pid).map(c => {
    const member = db.members.find(m => m.id === c.member_id);
    return { ...c, member_name: member?.name };
  });
  const reviews = db.reviews.filter(r => r.project_id === pid).map(r => {
    const reviewer = db.members.find(m => m.id === r.reviewer_id);
    const target = db.members.find(m => m.id === r.target_id);
    return { ...r, reviewer_name: reviewer?.name, target_name: target?.name };
  });

  res.json({ members, tasks, checkins, reviews });
});

// ── 启动 ─────────────────────────────────────────
const PORT = process.env.PORT || 3456;
app.listen(PORT, () => {
  console.log('小组作业追踪工具已启动: http://localhost:' + PORT);
});
