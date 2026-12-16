import express from 'express';
import cors from 'cors';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { v4 as uuidv4 } from 'uuid';
import { openDb, seedAgent, verifyPassword } from './db.js';
import { RegisterSchema, StatusEventSchema, EmployeeLoginSchema, EmployeeTestEventSchema } from './validation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'ems.db');
const db = openDb(DB_PATH);
const SESSION_SECRET = process.env.SESSION_SECRET || 'ems-dev-session-secret-change-me';
const sessions = new Map();
const employeeSessions = new Map();

const app = express();
app.set('trust proxy', 1);
app.use(cors({ credentials: true }));
app.use(express.json({ limit: '1mb' }));

function createSession(adminId){
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, { adminId, createdAt: Date.now(), expiresAt: Date.now() + 8*60*60*1000 });
  return token;
}
function parseCookies(req){
  const raw = req.headers.cookie || '';
  return Object.fromEntries(raw.split(';').map(p=>{ const i=p.indexOf('='); return i===-1?[p.trim(),'']:[p.slice(0,i).trim(), decodeURIComponent(p.slice(i+1))]; }));
}
function requireAuth(req,res,next){
  const token = parseCookies(req).ems_session;
  const session = sessions.get(token);
  if(!session || session.expiresAt < Date.now()) return res.status(401).json({error:'authentication_required'});
  const admin = db.prepare('SELECT id, username, role FROM admin_users WHERE id=?').get(session.adminId);
  if(!admin) return res.status(401).json({error:'invalid_session'});
  req.admin = admin;
  next();
}

function createEmployeeSession(employeeId){
  const token = crypto.randomBytes(32).toString('hex');
  employeeSessions.set(token, { employeeId, createdAt: Date.now(), expiresAt: Date.now() + 8*60*60*1000 });
  return token;
}
function requireEmployeeAuth(req,res,next){
  const token = parseCookies(req).emp_session;
  const session = employeeSessions.get(token);
  if(!session || session.expiresAt < Date.now()) return res.status(401).json({error:'authentication_required'});
  const employee = db.prepare('SELECT id, name, role, department FROM employees WHERE id=?').get(session.employeeId);
  if(!employee) return res.status(401).json({error:'invalid_session'});
  req.employee = employee;
  next();
}

app.get('/api/health', (_req,res)=> res.json({ok:true, time: nowIso()}));
app.post('/api/auth/login', (req,res)=>{
  const username = String(req.body?.username||'').trim();
  const password = String(req.body?.password||'');
  const admin = db.prepare('SELECT * FROM admin_users WHERE username=?').get(username);
  if(!admin || !verifyPassword(password, admin.password_salt, admin.password_hash)) return res.status(401).json({error:'invalid_credentials'});
  const token = createSession(admin.id);
  db.prepare('UPDATE admin_users SET last_login_at=? WHERE id=?').run(nowIso(), admin.id);
  res.setHeader('Set-Cookie', `ems_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${8*60*60}`);
  res.json({ ok:true, admin:{ id:admin.id, username:admin.username, role:admin.role, must_change_password: !!admin.must_change_password } });
});
app.post('/api/auth/logout', (req,res)=>{
  const token = parseCookies(req).ems_session;
  if(token) sessions.delete(token);
  res.setHeader('Set-Cookie', 'ems_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ok:true});
});
app.get('/api/auth/me', requireAuth, (req,res)=> res.json({ ok:true, admin:req.admin }));

app.post('/api/employee/login', (req,res)=>{
  const parsed = EmployeeLoginSchema.safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error: parsed.error.flatten()});
  const { username, password } = parsed.data;
  const user = db.prepare(`SELECT u.*, e.name, e.role, e.department FROM employee_users u JOIN employees e ON e.id=u.employee_id WHERE u.username=?`).get(username);
  if(!user || !verifyPassword(password, user.password_salt, user.password_hash)) return res.status(401).json({error:'invalid_credentials'});
  const token = createEmployeeSession(user.employee_id);
  db.prepare('UPDATE employee_users SET last_login_at=? WHERE employee_id=?').run(nowIso(), user.employee_id);
  res.setHeader('Set-Cookie', `emp_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${8*60*60}`);
  res.json({ ok:true, employee:{ id:user.employee_id, name:user.name, role:user.role, department:user.department, must_change_password: !!user.must_change_password } });
});
app.post('/api/employee/logout', (req,res)=>{
  const token = parseCookies(req).emp_session;
  if(token) employeeSessions.delete(token);
  res.setHeader('Set-Cookie', 'emp_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ok:true});
});
app.get('/api/employee/me', requireEmployeeAuth, (req,res)=> res.json({ ok:true, employee:req.employee }));

app.post('/api/employee/test-event', requireEmployeeAuth, (req,res)=>{
  const parsed = EmployeeTestEventSchema.safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error: parsed.error.flatten()});
  const p = parsed.data;
  const employeeId = req.employee.id;
  const agentId = `test-agent-${employeeId}`;
  const policy = {
    monitoring_enabled: true,
    camera_enabled: true,
    snapshot_storage: false,
    alert_thresholds: { away_seconds:30, idle_seconds:60, phone_seconds:20, sleeping_seconds:15, repeat_window_seconds:300 }
  };
  seedAgent(db, { id:agentId, employee_id:employeeId, computer_name:'Employee Test Portal', policy_json:policy });

  const opened = new Set();
  const resolved = new Set();
  const base = Date.now();
  const spanMs = p.duration_seconds * 1000;
  for(let i=0;i<p.observations;i++){
    const observed_at = new Date(base - spanMs + Math.round((spanMs*i)/Math.max(1,p.observations-1))).toISOString();
    const idleSeconds = p.status === 'computer_idle' ? Math.round((p.duration_seconds*i)/Math.max(1,p.observations-1)) : p.idle_seconds;
    const confidence = Math.min(1, Number((p.confidence + (i>0 ? 0.01*i : 0)).toFixed(3)));
    const event = {
      agent_id: agentId,
      employee_id: employeeId,
      status: p.status,
      confidence,
      observed_at,
      camera_available: p.status !== 'camera_unavailable',
      monitoring_active: true,
      paused: false,
      computer_activity: {
        idle_seconds: idleSeconds,
        active_window: 'EMS Employee Test Portal',
        active_app: 'ems-test-portal',
        is_idle: p.status === 'computer_idle' || idleSeconds >= 60
      },
      details: {
        reason: `manual_test_event_${p.status}`,
        source: 'employee_test_portal',
        test_mode: true,
        consecutive_observations: i+1,
        face_detected: !['no_person_detected','away_from_desk','camera_unavailable'].includes(p.status),
        idle_seconds: idleSeconds
      }
    };
    const row = {
      id: uuidv4(), employee_id: employeeId, agent_id: agentId, status: event.status,
      confidence: event.confidence, details_json: JSON.stringify(event.details),
      computer_activity: event.computer_activity.is_idle ? 'idle' : 'active',
      camera_available: event.camera_available ? 1:0,
      monitoring_active: 1, observed_at, created_at: nowIso()
    };
    db.prepare(`INSERT INTO status_events (id,employee_id,agent_id,status,confidence,details_json,computer_activity,camera_available,monitoring_active,observed_at,created_at)
      VALUES (@id,@employee_id,@agent_id,@status,@confidence,@details_json,@computer_activity,@camera_available,@monitoring_active,@observed_at,@created_at)`).run(row);
    db.prepare('UPDATE agents SET last_seen_at=?, camera_available=?, monitoring_active=?, paused=? WHERE id=?')
      .run(observed_at, row.camera_available, row.monitoring_active, 0, agentId);
    const result = evaluateAlerts(event, policy);
    result.openAlerts.forEach(a=> opened.add(a.type));
    result.resolvedTypes.forEach(t=> resolved.add(t));
  }
  const payload = getEmployeeState(employeeId);
  broadcast({ type:'status_update', payload });
  broadcast({ type:'alerts_update', payload: { employee_id:employeeId, openAlerts:payload.openAlerts } });
  res.json({ ok:true, events_created:p.observations, alerts_opened:[...opened], alerts_resolved:[...resolved] });
});

app.get('/employee/login', (req,res)=> res.sendFile(path.join(__dirname,'..','dashboard','employee','login.html')));
app.get('/employee', (req,res)=> res.sendFile(path.join(__dirname,'..','dashboard','employee','index.html')));
app.get('/employee/app.js', requireEmployeeAuth, (req,res)=> res.sendFile(path.join(__dirname,'..','dashboard','employee','app.js')));

app.use(express.static(path.join(__dirname, '..', 'dashboard')));
app.get('/', (req,res)=> res.sendFile(path.join(__dirname,'..','dashboard','index.html')));
app.get('/login', (req,res)=> res.sendFile(path.join(__dirname,'..','dashboard','login.html')));
app.get('/app.js', requireAuth, (req,res)=> res.sendFile(path.join(__dirname,'..','dashboard','app.js')));

app.use('/api', requireAuth);

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function nowIso(){ return new Date().toISOString(); }
function broadcast(msg){ const data = JSON.stringify(msg); for(const c of wss.clients){ if(c.readyState===1) c.send(data); } }

function getEmployeeState(employeeId){
  const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(employeeId);
  if(!emp) return null;
  const agent = db.prepare('SELECT * FROM agents WHERE employee_id=? ORDER BY last_seen_at DESC LIMIT 1').get(employeeId);
  const lastEvent = db.prepare('SELECT * FROM status_events WHERE employee_id=? ORDER BY observed_at DESC LIMIT 1').get(employeeId);
  const openAlerts = db.prepare("SELECT * FROM alerts WHERE employee_id=? AND status='open' ORDER BY last_seen_at DESC").all(employeeId);
  const snapshot = db.prepare('SELECT employee_id, captured_at, updated_at, image_jpg_base64 FROM agent_snapshots WHERE employee_id=?').get(employeeId);
  return {
    employee: emp,
    agent,
    lastEvent: lastEvent ? normalizeEvent(lastEvent) : null,
    openAlerts: openAlerts.map(normalizeAlert),
    snapshot: snapshot ? { ...snapshot, has_image: !!snapshot.image_jpg_base64 } : null
  };
}

function normalizeEvent(row){
  return { ...row, details: safeJson(row.details_json), camera_available: !!row.camera_available, monitoring_active: !!row.monitoring_active };
}
function normalizeAlert(row){ return { ...row, metadata: safeJson(row.metadata_json) }; }
function safeJson(s){ try { return s ? JSON.parse(s) : null; } catch { return null; } }

function listDashboard(){
  const employees = db.prepare('SELECT * FROM employees ORDER BY name').all();
  return employees.map(e => getEmployeeState(e.id));
}

function upsertOpenAlert({employee_id, agent_id, type, severity, message, confidence, metadata}){
  const t = nowIso();
  const existing = db.prepare("SELECT * FROM alerts WHERE employee_id=? AND type=? AND status='open'").get(employee_id, type);
  if(existing){
    db.prepare("UPDATE alerts SET last_seen_at=?, confidence=?, message=?, metadata_json=? WHERE id=?")
      .run(t, confidence ?? existing.confidence, message, JSON.stringify(metadata||{}), existing.id);
    return { ...existing, last_seen_at:t, confidence: confidence ?? existing.confidence, message, metadata: metadata||{} };
  }
  const row = { id: uuidv4(), employee_id, agent_id, type, severity, message, confidence: confidence ?? null, status:'open', started_at:t, last_seen_at:t, resolved_at:null, acknowledged_at:null, acknowledged_by:null, metadata_json: JSON.stringify(metadata||{}) };
  db.prepare(`INSERT INTO alerts (id,employee_id,agent_id,type,severity,message,confidence,status,started_at,last_seen_at,metadata_json)
    VALUES (@id,@employee_id,@agent_id,@type,@severity,@message,@confidence,@status,@started_at,@last_seen_at,@metadata_json)`).run(row);
  return normalizeAlert(row);
}
function resolveAlert(employee_id, type){
  const t = nowIso();
  const r = db.prepare("UPDATE alerts SET status='resolved', resolved_at=? WHERE employee_id=? AND type=? AND status='open'").run(t, employee_id, type);
  return r.changes>0;
}

function evaluateAlerts(event, policy){
  const empId = event.employee_id;
  const thresholds = { away_seconds:300, idle_seconds:300, phone_seconds:120, sleeping_seconds:60, repeat_window_seconds:600, ...(policy.alert_thresholds||{}) };
  const recentWindow = `-${thresholds.repeat_window_seconds} seconds`;
  const since = new Date(Date.now() - thresholds.repeat_window_seconds*1000).toISOString();
  const recent = db.prepare("SELECT status, observed_at, confidence FROM status_events WHERE employee_id=? AND observed_at>=? ORDER BY observed_at DESC").all(empId, since);
  const open = [];
  const resolvedTypes = [];

  // helper: count consecutive from latest matching statuses
  const countConsecutive = (pred) => { let n=0; for(const r of recent){ if(pred(r.status)) n++; else break; } return n; };
  const durationFor = (pred) => {
    let count=0; let first=null; for(const r of recent){ if(pred(r.status)){ count++; first=r.observed_at; } else break; }
    if(count<2 || !first) return 0;
    const latest = new Date(recent[0].observed_at).getTime();
    const start = new Date(first).getTime();
    return Math.max(0, Math.round((latest-start)/1000));
  };

  if(!event.camera_available || event.status==='camera_unavailable'){
    open.push(upsertOpenAlert({employee_id:empId, agent_id:event.agent_id, type:'camera_unavailable', severity:'warning', message:'Webcam unavailable or permission missing', confidence:event.confidence, metadata:{observed_at:event.observed_at}}));
  } else { if(resolveAlert(empId,'camera_unavailable')) resolvedTypes.push('camera_unavailable'); }

  const awayDur = durationFor(s => s==='away_from_desk' || s==='no_person_detected');
  if(awayDur >= thresholds.away_seconds){
    open.push(upsertOpenAlert({employee_id:empId, agent_id:event.agent_id, type:'extended_absence', severity:'warning', message:`Away from desk for ~${awayDur}s`, confidence:event.confidence, metadata:{duration_seconds:awayDur}}));
  } else if(resolveAlert(empId,'extended_absence')) resolvedTypes.push('extended_absence');

  const idleSecs = Number(event.computer_activity?.idle_seconds || 0);
  if(event.status==='computer_idle' || idleSecs >= thresholds.idle_seconds){
    open.push(upsertOpenAlert({employee_id:empId, agent_id:event.agent_id, type:'prolonged_inactivity', severity:'info', message:`Computer inactive for ~${Math.max(idleSecs, durationFor(s=>s==='computer_idle'))}s`, confidence:event.confidence, metadata:{idle_seconds:idleSecs}}));
  } else if(resolveAlert(empId,'prolonged_inactivity')) resolvedTypes.push('prolonged_inactivity');

  const phoneDur = durationFor(s=>s==='possibly_using_mobile_phone');
  const phoneConsec = countConsecutive(s=>s==='possibly_using_mobile_phone');
  if(phoneDur >= thresholds.phone_seconds && phoneConsec >= 2){
    open.push(upsertOpenAlert({employee_id:empId, agent_id:event.agent_id, type:'possible_phone_usage', severity:'warning', message:`Possible phone usage observed for ~${phoneDur}s (consecutive observations: ${phoneConsec})`, confidence:event.confidence, metadata:{duration_seconds:phoneDur, consecutive_observations:phoneConsec}}));
  } else if(resolveAlert(empId,'possible_phone_usage')) resolvedTypes.push('possible_phone_usage');

  const sleepConsec = countConsecutive(s=>s==='possibly_sleeping');
  const sleepDur = durationFor(s=>s==='possibly_sleeping');
  if(sleepConsec >= 2 && sleepDur >= thresholds.sleeping_seconds){
    open.push(upsertOpenAlert({employee_id:empId, agent_id:event.agent_id, type:'possible_sleeping', severity:'critical', message:`Possible sleeping/eyes-closed pattern observed (${sleepConsec} consecutive checks, ~${sleepDur}s)`, confidence:event.confidence, metadata:{consecutive_observations:sleepConsec, duration_seconds:sleepDur}}));
  } else if(resolveAlert(empId,'possible_sleeping')) resolvedTypes.push('possible_sleeping');

  // if camera back and person present, resolve camera_unavailable handled above; also resolve absence if working
  if(event.status==='working_present'){
    if(resolveAlert(empId,'extended_absence')) resolvedTypes.push('extended_absence');
  }
  return { openAlerts: open, resolvedTypes };
}

app.get('/api/snapshots/:employeeId', (req,res)=>{
  const row = db.prepare('SELECT image_jpg_base64, captured_at, updated_at FROM agent_snapshots WHERE employee_id=?').get(req.params.employeeId);
  if(!row || !row.image_jpg_base64) return res.status(404).json({error:'no_snapshot'});
  res.json({ image_jpg_base64: row.image_jpg_base64, captured_at: row.captured_at, updated_at: row.updated_at });
});

app.get('/api/employees', (_req,res)=>{
  res.json(listDashboard());
});

app.post('/api/agents/register', (req,res)=>{
  const parsed = RegisterSchema.safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error: parsed.error.flatten()});
  const p = parsed.data;
  const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(p.employee_id);
  if(!emp) return res.status(404).json({error:'employee_not_found'});
  seedAgent(db, { id:p.agent_id, employee_id:p.employee_id, computer_name:p.computer_name, policy_json:p.policy });
  // consent must be confirmed by agent side AND employee record flagged (policy)
  const consentOk = !!emp.consent_given && !!p.consent_confirmed;
  const response = { ok:true, consent_ok: consentOk, employee: {id:emp.id, name:emp.name}, policy: p.policy, server_time: nowIso() };
  broadcast({ type:'agent_registered', payload: { employee_id: p.employee_id, agent_id: p.agent_id, consent_ok: consentOk, time: response.server_time } });
  res.json(response);
});

app.post('/api/events', (req,res)=>{
  const parsed = StatusEventSchema.safeParse(req.body);
  if(!parsed.success) return res.status(400).json({error: parsed.error.flatten()});
  const e = parsed.data;
  const emp = db.prepare('SELECT * FROM employees WHERE id=?').get(e.employee_id);
  if(!emp) return res.status(404).json({error:'employee_not_found'});
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(e.agent_id);
  const policy = safeJson(agent?.policy_json) || {};
  const observed_at = e.observed_at || nowIso();
  const row = {
    id: uuidv4(), employee_id: e.employee_id, agent_id: e.agent_id, status: e.status,
    confidence: e.confidence, details_json: JSON.stringify(e.details||{}),
    computer_activity: e.computer_activity?.is_idle ? 'idle' : 'active',
    camera_available: e.camera_available ? 1:0,
    monitoring_active: e.monitoring_active ? 1:0,
    observed_at, created_at: nowIso()
  };
  db.prepare(`INSERT INTO status_events (id,employee_id,agent_id,status,confidence,details_json,computer_activity,camera_available,monitoring_active,observed_at,created_at)
    VALUES (@id,@employee_id,@agent_id,@status,@confidence,@details_json,@computer_activity,@camera_available,@monitoring_active,@observed_at,@created_at)`).run(row);
  db.prepare('UPDATE agents SET last_seen_at=?, camera_available=?, monitoring_active=?, paused=? WHERE id=?')
    .run(observed_at, row.camera_available, row.monitoring_active, e.paused?1:0, e.agent_id);

  if(e.snapshot_jpg_base64 && policy.snapshot_storage){
    db.prepare(`INSERT INTO agent_snapshots (agent_id,employee_id,image_jpg_base64,captured_at,updated_at)
      VALUES (?,?,?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET image_jpg_base64=excluded.image_jpg_base64, captured_at=excluded.captured_at, updated_at=excluded.updated_at`)
      .run(e.agent_id, e.employee_id, e.snapshot_jpg_base64, observed_at, nowIso());
  }

  const alertResult = evaluateAlerts({ ...e, observed_at }, policy);
  const payload = getEmployeeState(e.employee_id);
  broadcast({ type:'status_update', payload });
  if(alertResult.openAlerts.length || alertResult.resolvedTypes.length){
    broadcast({ type:'alerts_update', payload: { employee_id: e.employee_id, openAlerts: payload.openAlerts } });
  }
  res.json({ ok:true, event_id: row.id, alerts_opened: alertResult.openAlerts.map(a=>a.type), alerts_resolved: alertResult.resolvedTypes });
});

app.get('/api/alerts', (req,res)=>{
  const status = req.query.status || 'open';
  const rows = db.prepare('SELECT a.*, e.name as employee_name FROM alerts a JOIN employees e ON e.id=a.employee_id WHERE a.status=? ORDER BY a.last_seen_at DESC LIMIT 200').all(status);
  res.json(rows.map(r=>({ ...normalizeAlert(r), employee_name:r.employee_name })));
});

app.post('/api/alerts/:id/ack', (req,res)=>{
  const { id } = req.params;
  const by = (req.body && req.body.acknowledged_by) || 'manager';
  const t = nowIso();
  const r = db.prepare("UPDATE alerts SET acknowledged_at=?, acknowledged_by=? WHERE id=?").run(t, by, id);
  if(!r.changes) return res.status(404).json({error:'not_found'});
  const row = db.prepare('SELECT a.*, e.name as employee_name FROM alerts a JOIN employees e ON e.id=a.employee_id WHERE a.id=?').get(id);
  broadcast({ type:'alert_ack', payload: { id, acknowledged_at:t, acknowledged_by:by, employee_id: row.employee_id } });
  res.json({ ok:true, alert: { ...normalizeAlert(row), employee_name: row.employee_name } });
});

app.post('/api/employees/:id/consent', (req,res)=>{
  const { id } = req.params;
  const consent = req.body?.consent ? 1 : 0;
  const r = db.prepare('UPDATE employees SET consent_given=? WHERE id=?').run(consent, id);
  if(!r.changes) return res.status(404).json({error:'not_found'});
  broadcast({ type:'consent_update', payload: { employee_id:id, consent_given: !!consent } });
  res.json({ok:true});
});

app.get('/api/employees/:id/events', (req,res)=>{
  const { id } = req.params;
  const rows = db.prepare('SELECT * FROM status_events WHERE employee_id=? ORDER BY observed_at DESC LIMIT 100').all(id);
  res.json(rows.map(normalizeEvent));
});

wss.on('connection', (ws)=>{
  ws.send(JSON.stringify({ type:'snapshot', payload: { time: nowIso(), employees: listDashboard() } }));
});

server.listen(PORT, ()=> console.log(`EMS server listening on http://localhost:${PORT}`));
