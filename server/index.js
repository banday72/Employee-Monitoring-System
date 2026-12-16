import express from 'express';
import cors from 'cors';
import http from 'http';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { WebSocketServer } from 'ws';
import { v4 as uuidv4 } from 'uuid';
import { openDb, seedAgent, verifyPassword, hashPassword } from './db.js';
import {
  RegisterSchema,
  StatusEventSchema,
  AgentLoginSchema,
  AdminUserCreateSchema,
  AdminUserUpdateSchema,
  ManagerAssignSchema
} from './validation.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

const ROLE_PERMISSIONS = {
  admin: new Set([
    'view_all', 'view_team', 'view_operational', 'view_events',
    'view_snapshots', 'ack_alerts', 'manage_consent', 'manage_users',
    'manage_managers'
  ]),
  hr: new Set([
    'view_all', 'view_team', 'view_events', 'view_snapshots',
    'ack_alerts', 'manage_consent', 'manage_managers'
  ]),
  manager: new Set([
    'view_team', 'view_events', 'view_snapshots', 'ack_alerts'
  ]),
  networks: new Set([
    'view_operational', 'ack_alerts'
  ])
};

const OPERATIONAL_ALERT_TYPES = new Set([
  'camera_unavailable',
  'prolonged_inactivity'
]);

function nowIso() {
  return new Date().toISOString();
}

function permissionsForRole(role) {
  return Array.from(ROLE_PERMISSIONS[role] || []);
}

function hasPermission(admin, permission) {
  return Boolean(admin && (ROLE_PERMISSIONS[admin.role] || new Set()).has(permission));
}

export function createApp({
  dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'ems.db')
} = {}) {
  const db = openDb(dbPath);
  const sessions = new Map();
  const agentSessions = new Map();

  const app = express();
  app.set('trust proxy', 1);
  app.use(cors({ credentials: true }));
  app.use(express.json({ limit: '1mb' }));

  function parseCookies(req) {
    const raw = req.headers.cookie || '';
    return Object.fromEntries(raw.split(';').map((part) => {
      const index = part.indexOf('=');
      return index === -1
        ? [part.trim(), '']
        : [part.slice(0, index).trim(), decodeURIComponent(part.slice(index + 1))];
    }));
  }

  function createSession(adminId) {
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, {
      adminId,
      createdAt: Date.now(),
      expiresAt: Date.now() + 8 * 60 * 60 * 1000
    });
    return token;
  }

  function createAgentSession(employeeId) {
    const token = crypto.randomBytes(32).toString('hex');
    agentSessions.set(token, {
      employeeId,
      createdAt: Date.now(),
      expiresAt: Date.now() + 12 * 60 * 60 * 1000
    });
    return token;
  }

  function adminFromRequest(req) {
    const token = parseCookies(req).ems_session;
    const session = sessions.get(token);
    if (!session || session.expiresAt < Date.now()) return null;
    const row = db.prepare(
      'SELECT id, username, role, employee_id FROM admin_users WHERE id=?'
    ).get(session.adminId);
    if (!row) return null;
    return { ...row, permissions: permissionsForRole(row.role) };
  }

  function requireAuth(req, res, next) {
    const admin = adminFromRequest(req);
    if (!admin) return res.status(401).json({ error: 'authentication_required' });
    req.admin = admin;
    next();
  }

  function requirePermission(...permissions) {
    return (req, res, next) => {
      const allowed = permissions.some((permission) => hasPermission(req.admin, permission));
      if (!allowed) return res.status(403).json({ error: 'forbidden' });
      next();
    };
  }

  function getAgentToken(req) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
    return parseCookies(req).agent_token;
  }

  function requireAgentAuth(req, res, next) {
    const token = getAgentToken(req);
    const session = agentSessions.get(token);
    if (!session || session.expiresAt < Date.now()) {
      return res.status(401).json({ error: 'agent_authentication_required' });
    }
    const employee = db.prepare('SELECT id, name FROM employees WHERE id=?').get(session.employeeId);
    if (!employee) return res.status(401).json({ error: 'invalid_agent_session' });
    req.agentEmployeeId = employee.id;
    next();
  }

  function safeJson(value) {
    try {
      return value ? JSON.parse(value) : null;
    } catch {
      return null;
    }
  }

  function normalizeEvent(row) {
    return {
      ...row,
      details: safeJson(row.details_json),
      camera_available: !!row.camera_available,
      monitoring_active: !!row.monitoring_active
    };
  }

  function normalizeAlert(row) {
    return { ...row, metadata: safeJson(row.metadata_json) };
  }

  function employeeExists(employeeId) {
    return Boolean(db.prepare('SELECT 1 FROM employees WHERE id=?').get(employeeId));
  }

  function visibleEmployeeIds(admin) {
    if (
      hasPermission(admin, 'view_all') ||
      hasPermission(admin, 'view_operational')
    ) return null;
    if (!hasPermission(admin, 'view_team') || !admin.employee_id) return new Set();
    const rows = db.prepare(`
      WITH RECURSIVE tree(id) AS (
        SELECT ?
        UNION
        SELECT e.id FROM employees e JOIN tree t ON e.manager_id = t.id
      )
      SELECT id FROM tree
    `).all(admin.employee_id);
    return new Set(rows.map((row) => row.id));
  }

  function canSeeEmployee(admin, employeeId) {
    const ids = visibleEmployeeIds(admin);
    return ids === null || ids.has(employeeId);
  }

  function isOperationalAlert(alert) {
    return OPERATIONAL_ALERT_TYPES.has(alert.type);
  }

  function canSeeAlert(admin, alert) {
    if (!canSeeEmployee(admin, alert.employee_id)) return false;
    if (admin.role === 'networks') return isOperationalAlert(alert);
    return true;
  }

  function canAckAlert(admin, alert) {
    if (!hasPermission(admin, 'ack_alerts')) return false;
    return canSeeAlert(admin, alert);
  }

  function visibleEmployeeRows(admin) {
    const ids = visibleEmployeeIds(admin);
    const rows = db.prepare('SELECT * FROM employees ORDER BY name').all();
    if (ids === null) return rows;
    return rows.filter((row) => ids.has(row.id));
  }

  function getEmployeeState(employeeId) {
    const employee = db.prepare('SELECT * FROM employees WHERE id=?').get(employeeId);
    if (!employee) return null;
    const agent = db.prepare(
      'SELECT * FROM agents WHERE employee_id=? ORDER BY last_seen_at DESC LIMIT 1'
    ).get(employeeId);
    const lastEvent = db.prepare(
      'SELECT * FROM status_events WHERE employee_id=? ORDER BY observed_at DESC LIMIT 1'
    ).get(employeeId);
    const openAlerts = db.prepare(
      "SELECT * FROM alerts WHERE employee_id=? AND status='open' ORDER BY last_seen_at DESC"
    ).all(employeeId);
    const snapshot = db.prepare(
      'SELECT employee_id, captured_at, updated_at, image_jpg_base64 FROM agent_snapshots WHERE employee_id=?'
    ).get(employeeId);
    return {
      employee,
      agent,
      lastEvent: lastEvent ? normalizeEvent(lastEvent) : null,
      openAlerts: openAlerts.map(normalizeAlert),
      snapshot: snapshot ? { ...snapshot, has_image: !!snapshot.image_jpg_base64 } : null
    };
  }

  function sanitizeEmployeeState(item, admin) {
    if (!item) return null;
    if (admin.role !== 'networks') return item;
    return {
      employee: {
        id: item.employee.id,
        name: item.employee.name,
        role: item.employee.role,
        department: item.employee.department
      },
      agent: item.agent ? {
        last_seen_at: item.agent.last_seen_at,
        camera_available: !!item.agent.camera_available,
        monitoring_active: !!item.agent.monitoring_active,
        paused: !!item.agent.paused
      } : null,
      lastEvent: item.lastEvent ? {
        status: item.lastEvent.status,
        confidence: item.lastEvent.confidence,
        observed_at: item.lastEvent.observed_at,
        camera_available: !!item.lastEvent.camera_available,
        monitoring_active: !!item.lastEvent.monitoring_active
      } : null,
      openAlerts: (item.openAlerts || []).filter(isOperationalAlert),
      snapshot: null
    };
  }

  function listDashboard(admin) {
    return visibleEmployeeRows(admin)
      .map((employee) => getEmployeeState(employee.id))
      .filter(Boolean)
      .map((item) => sanitizeEmployeeState(item, admin));
  }

  function listAlerts(admin, status) {
    const rows = db.prepare(`
      SELECT a.*, e.name AS employee_name
      FROM alerts a JOIN employees e ON e.id=a.employee_id
      WHERE a.status=? ORDER BY a.last_seen_at DESC LIMIT 200
    `).all(status);
    return rows
      .filter((row) => canSeeAlert(admin, row))
      .map((row) => ({ ...normalizeAlert(row), employee_name: row.employee_name }));
  }

  function upsertOpenAlert({
    employee_id,
    agent_id,
    type,
    severity,
    message,
    confidence,
    metadata
  }) {
    const timestamp = nowIso();
    const existing = db.prepare(
      "SELECT * FROM alerts WHERE employee_id=? AND type=? AND status='open'"
    ).get(employee_id, type);
    if (existing) {
      db.prepare(
        'UPDATE alerts SET last_seen_at=?, confidence=?, message=?, metadata_json=? WHERE id=?'
      ).run(
        timestamp,
        confidence ?? existing.confidence,
        message,
        JSON.stringify(metadata || {}),
        existing.id
      );
      return {
        ...existing,
        last_seen_at: timestamp,
        confidence: confidence ?? existing.confidence,
        message,
        metadata: metadata || {}
      };
    }
    const row = {
      id: uuidv4(),
      employee_id,
      agent_id,
      type,
      severity,
      message,
      confidence: confidence ?? null,
      status: 'open',
      started_at: timestamp,
      last_seen_at: timestamp,
      resolved_at: null,
      acknowledged_at: null,
      acknowledged_by: null,
      metadata_json: JSON.stringify(metadata || {})
    };
    db.prepare(`
      INSERT INTO alerts (
        id, employee_id, agent_id, type, severity, message, confidence,
        status, started_at, last_seen_at, metadata_json
      ) VALUES (
        @id, @employee_id, @agent_id, @type, @severity, @message, @confidence,
        @status, @started_at, @last_seen_at, @metadata_json
      )
    `).run(row);
    return normalizeAlert(row);
  }

  function resolveAlert(employeeId, type) {
    const timestamp = nowIso();
    const result = db.prepare(
      "UPDATE alerts SET status='resolved', resolved_at=? WHERE employee_id=? AND type=? AND status='open'"
    ).run(timestamp, employeeId, type);
    return result.changes > 0;
  }

  function evaluateAlerts(event, policy) {
    const employeeId = event.employee_id;
    const thresholds = {
      away_seconds: 300,
      idle_seconds: 300,
      phone_seconds: 180,
      sleeping_seconds: 180,
      repeat_window_seconds: 600,
      ...(policy.alert_thresholds || {})
    };
    const since = new Date(Date.now() - thresholds.repeat_window_seconds * 1000).toISOString();
    const recent = db.prepare(
      'SELECT status, observed_at, confidence FROM status_events WHERE employee_id=? AND observed_at>=? ORDER BY observed_at DESC'
    ).all(employeeId, since);
    const open = [];
    const resolvedTypes = [];

    const countConsecutive = (predicate) => {
      let count = 0;
      for (const row of recent) {
        if (predicate(row.status)) count += 1;
        else break;
      }
      return count;
    };

    const durationFor = (predicate) => {
      let count = 0;
      let first = null;
      for (const row of recent) {
        if (predicate(row.status)) {
          count += 1;
          first = row.observed_at;
        } else break;
      }
      if (count < 2 || !first) return 0;
      const latest = new Date(recent[0].observed_at).getTime();
      const start = new Date(first).getTime();
      return Math.max(0, Math.round((latest - start) / 1000));
    };

    if (!event.camera_available || event.status === 'camera_unavailable') {
      open.push(upsertOpenAlert({
        employee_id: employeeId,
        agent_id: event.agent_id,
        type: 'camera_unavailable',
        severity: 'warning',
        message: 'Webcam unavailable or permission missing',
        confidence: event.confidence,
        metadata: { observed_at: event.observed_at }
      }));
    } else if (resolveAlert(employeeId, 'camera_unavailable')) {
      resolvedTypes.push('camera_unavailable');
    }

    const awayDuration = durationFor((status) => (
      status === 'away_from_desk' || status === 'no_person_detected'
    ));
    if (awayDuration >= thresholds.away_seconds) {
      open.push(upsertOpenAlert({
        employee_id: employeeId,
        agent_id: event.agent_id,
        type: 'extended_absence',
        severity: 'warning',
        message: `Away from desk for ~${awayDuration}s`,
        confidence: event.confidence,
        metadata: { duration_seconds: awayDuration }
      }));
    } else if (resolveAlert(employeeId, 'extended_absence')) {
      resolvedTypes.push('extended_absence');
    }

    const idleSeconds = Number(event.computer_activity?.idle_seconds || 0);
    if (event.status === 'computer_idle' || idleSeconds >= thresholds.idle_seconds) {
      const idleDuration = Math.max(
        idleSeconds,
        durationFor((status) => status === 'computer_idle')
      );
      open.push(upsertOpenAlert({
        employee_id: employeeId,
        agent_id: event.agent_id,
        type: 'prolonged_inactivity',
        severity: 'info',
        message: `Computer inactive for ~${idleDuration}s`,
        confidence: event.confidence,
        metadata: { idle_seconds: idleSeconds }
      }));
    } else if (resolveAlert(employeeId, 'prolonged_inactivity')) {
      resolvedTypes.push('prolonged_inactivity');
    }

    const phoneDuration = durationFor((status) => status === 'possibly_using_mobile_phone');
    const phoneConsecutive = countConsecutive((status) => status === 'possibly_using_mobile_phone');
    if (phoneDuration >= thresholds.phone_seconds && phoneConsecutive >= 2) {
      open.push(upsertOpenAlert({
        employee_id: employeeId,
        agent_id: event.agent_id,
        type: 'possible_phone_usage',
        severity: 'warning',
        message: `Possible phone usage observed for ~${phoneDuration}s (consecutive observations: ${phoneConsecutive})`,
        confidence: event.confidence,
        metadata: {
          duration_seconds: phoneDuration,
          consecutive_observations: phoneConsecutive
        }
      }));
    } else if (resolveAlert(employeeId, 'possible_phone_usage')) {
      resolvedTypes.push('possible_phone_usage');
    }

    const sleepConsecutive = countConsecutive((status) => status === 'possibly_sleeping');
    const sleepDuration = durationFor((status) => status === 'possibly_sleeping');
    if (sleepConsecutive >= 2 && sleepDuration >= thresholds.sleeping_seconds) {
      open.push(upsertOpenAlert({
        employee_id: employeeId,
        agent_id: event.agent_id,
        type: 'possible_sleeping',
        severity: 'critical',
        message: `Possible sleeping/eyes-closed pattern observed (${sleepConsecutive} consecutive checks, ~${sleepDuration}s)`,
        confidence: event.confidence,
        metadata: {
          consecutive_observations: sleepConsecutive,
          duration_seconds: sleepDuration
        }
      }));
    } else if (resolveAlert(employeeId, 'possible_sleeping')) {
      resolvedTypes.push('possible_sleeping');
    }

    if (event.status === 'working_present') {
      if (resolveAlert(employeeId, 'extended_absence')) {
        resolvedTypes.push('extended_absence');
      }
    }

    return { openAlerts: open, resolvedTypes };
  }

  function sanitizeMessage(message, admin) {
    if (!message) return null;
    if (admin.role !== 'networks') return message;
    if (message.type === 'snapshot') {
      return {
        type: 'snapshot',
        payload: {
          time: message.payload?.time,
          employees: (message.payload?.employees || [])
            .filter((item) => item?.employee && canSeeEmployee(admin, item.employee.id))
            .map((item) => sanitizeEmployeeState(item, admin))
        }
      };
    }
    if (message.type === 'status_update') {
      const item = message.payload;
      if (!item?.employee || !canSeeEmployee(admin, item.employee.id)) return null;
      return { type: 'status_update', payload: sanitizeEmployeeState(item, admin) };
    }
    if (message.type === 'alerts_update') {
      const payload = message.payload || {};
      if (payload.employee_id && !canSeeEmployee(admin, payload.employee_id)) return null;
      return {
        type: 'alerts_update',
        payload: {
          ...payload,
          openAlerts: (payload.openAlerts || []).filter(isOperationalAlert)
        }
      };
    }
    if (message.type === 'agent_registered') {
      const payload = message.payload || {};
      if (!canSeeEmployee(admin, payload.employee_id)) return null;
      return {
        type: 'agent_registered',
        payload: {
          employee_id: payload.employee_id,
          time: payload.time
        }
      };
    }
    if (message.type === 'consent_update') return null;
    return message;
  }

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws' });

  function broadcast(message, employeeId) {
    for (const client of wss.clients) {
      if (client.readyState !== 1 || !client.admin) continue;
      if (employeeId && !canSeeEmployee(client.admin, employeeId)) continue;
      const sanitized = sanitizeMessage(message, client.admin);
      if (sanitized) client.send(JSON.stringify(sanitized));
    }
  }

  app.get('/api/health', (_req, res) => res.json({ ok: true, time: nowIso() }));

  app.post('/api/auth/login', (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const admin = db.prepare('SELECT * FROM admin_users WHERE username=?').get(username);
    if (!admin || !verifyPassword(password, admin.password_salt, admin.password_hash)) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    const token = createSession(admin.id);
    db.prepare('UPDATE admin_users SET last_login_at=? WHERE id=?').run(nowIso(), admin.id);
    const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader(
      'Set-Cookie',
      `ems_session=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${8 * 60 * 60}${secure ? '; Secure' : ''}`
    );
    res.json({
      ok: true,
      admin: {
        id: admin.id,
        username: admin.username,
        role: admin.role,
        employee_id: admin.employee_id || null,
        must_change_password: !!admin.must_change_password,
        permissions: permissionsForRole(admin.role)
      }
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const token = parseCookies(req).ems_session;
    if (token) sessions.delete(token);
    res.setHeader(
      'Set-Cookie',
      'ems_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
    );
    res.json({ ok: true });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ ok: true, admin: req.admin });
  });

  app.post('/api/agent/login', (req, res) => {
    const parsed = AgentLoginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const { username, password } = parsed.data;
    const user = db.prepare(`
      SELECT u.*, e.name, e.consent_given
      FROM employee_users u JOIN employees e ON e.id=u.employee_id
      WHERE u.username=?
    `).get(username.trim());
    if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
      return res.status(401).json({ error: 'invalid_credentials' });
    }
    if (!user.consent_given) {
      return res.status(403).json({ error: 'consent_not_recorded' });
    }
    const token = createAgentSession(user.employee_id);
    db.prepare(
      'UPDATE employee_users SET last_login_at=? WHERE employee_id=?'
    ).run(nowIso(), user.employee_id);
    res.json({
      ok: true,
      token,
      employee: { id: user.employee_id, name: user.name },
      server_time: nowIso()
    });
  });

  app.use(express.static(path.join(__dirname, '..', 'dashboard')));
  app.get('/', (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'dashboard', 'index.html'));
  });
  app.get('/login', (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'dashboard', 'login.html'));
  });
  app.get('/app.js', requireAuth, (_req, res) => {
    res.sendFile(path.join(__dirname, '..', 'dashboard', 'app.js'));
  });

  app.use('/api', (req, res, next) => {
    if (req.path === '/agents/register' || req.path === '/events') {
      return requireAgentAuth(req, res, next);
    }
    return requireAuth(req, res, next);
  });

  app.get('/api/admin/users', requirePermission('manage_users'), (_req, res) => {
    const rows = db.prepare(
      'SELECT id, username, role, employee_id, must_change_password, created_at, last_login_at FROM admin_users ORDER BY username'
    ).all();
    res.json(rows.map((row) => ({ ...row, permissions: permissionsForRole(row.role) })));
  });

  app.post('/api/admin/users', requirePermission('manage_users'), (req, res) => {
    const parsed = AdminUserCreateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const data = parsed.data;
    const username = data.username.trim();
    const employeeId = data.employee_id || null;
    if (db.prepare('SELECT 1 FROM admin_users WHERE username=?').get(username)) {
      return res.status(409).json({ error: 'username_exists' });
    }
    if (employeeId && !employeeExists(employeeId)) {
      return res.status(404).json({ error: 'employee_not_found' });
    }
    const id = uuidv4();
    const { salt, hash } = hashPassword(data.password);
    db.prepare(`
      INSERT INTO admin_users (
        id, username, password_hash, password_salt, role, employee_id,
        must_change_password, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      username,
      hash,
      salt,
      data.role,
      employeeId,
      data.must_change_password ? 1 : 0,
      nowIso()
    );
    res.status(201).json({
      ok: true,
      user: {
        id,
        username,
        role: data.role,
        employee_id: employeeId,
        must_change_password: !!data.must_change_password,
        permissions: permissionsForRole(data.role)
      }
    });
  });

  app.patch('/api/admin/users/:id', requirePermission('manage_users'), (req, res) => {
    const parsed = AdminUserUpdateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const current = db.prepare('SELECT * FROM admin_users WHERE id=?').get(req.params.id);
    if (!current) return res.status(404).json({ error: 'not_found' });
    const patch = parsed.data;
    const nextRole = patch.role ?? current.role;
    const nextEmployeeId = patch.employee_id !== undefined
      ? patch.employee_id
      : current.employee_id;
    if (nextRole === 'manager' && !nextEmployeeId) {
      return res.status(400).json({ error: 'manager_requires_employee_id' });
    }
    if (patch.employee_id && !employeeExists(patch.employee_id)) {
      return res.status(404).json({ error: 'employee_not_found' });
    }
    if (current.role === 'admin' && nextRole !== 'admin') {
      const adminCount = db.prepare("SELECT COUNT(*) AS c FROM admin_users WHERE role='admin'").get().c;
      if (adminCount <= 1) return res.status(400).json({ error: 'cannot_demote_last_admin' });
    }
    const password = patch.password
      ? hashPassword(patch.password)
      : { hash: current.password_hash, salt: current.password_salt };
    const mustChangePassword = patch.must_change_password === undefined
      ? current.must_change_password
      : (patch.must_change_password ? 1 : 0);
    db.prepare(`
      UPDATE admin_users
      SET username=?, password_hash=?, password_salt=?, role=?, employee_id=?, must_change_password=?
      WHERE id=?
    `).run(
      current.username,
      password.hash,
      password.salt,
      nextRole,
      nextEmployeeId || null,
      mustChangePassword,
      current.id
    );
    const updated = db.prepare(
      'SELECT id, username, role, employee_id, must_change_password FROM admin_users WHERE id=?'
    ).get(current.id);
    res.json({ ok: true, user: { ...updated, permissions: permissionsForRole(updated.role) } });
  });

  app.delete('/api/admin/users/:id', requirePermission('manage_users'), (req, res) => {
    if (req.params.id === req.admin.id) {
      return res.status(400).json({ error: 'cannot_delete_self' });
    }
    const current = db.prepare('SELECT * FROM admin_users WHERE id=?').get(req.params.id);
    if (!current) return res.status(404).json({ error: 'not_found' });
    if (current.role === 'admin') {
      const adminCount = db.prepare("SELECT COUNT(*) AS c FROM admin_users WHERE role='admin'").get().c;
      if (adminCount <= 1) return res.status(400).json({ error: 'cannot_delete_last_admin' });
    }
    db.prepare('DELETE FROM admin_users WHERE id=?').run(current.id);
    res.json({ ok: true });
  });

  app.patch(
    '/api/employees/:id/manager',
    requirePermission('manage_managers'),
    (req, res) => {
      const parsed = ManagerAssignSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
      if (!employeeExists(req.params.id)) {
        return res.status(404).json({ error: 'employee_not_found' });
      }
      const managerId = parsed.data.manager_id;
      if (managerId && !employeeExists(managerId)) {
        return res.status(404).json({ error: 'manager_not_found' });
      }
      if (managerId === req.params.id) {
        return res.status(400).json({ error: 'manager_cannot_be_self' });
      }
      let cursor = managerId;
      while (cursor) {
        if (cursor === req.params.id) {
          return res.status(400).json({ error: 'manager_cycle' });
        }
        const row = db.prepare('SELECT manager_id FROM employees WHERE id=?').get(cursor);
        cursor = row?.manager_id || null;
      }
      db.prepare('UPDATE employees SET manager_id=? WHERE id=?').run(managerId, req.params.id);
      res.json({ ok: true, employee_id: req.params.id, manager_id: managerId });
    }
  );

  app.get('/api/snapshots/:employeeId', requirePermission('view_snapshots'), (req, res) => {
    if (!canSeeEmployee(req.admin, req.params.employeeId)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const employee = db.prepare(
      'SELECT consent_given FROM employees WHERE id=?'
    ).get(req.params.employeeId);
    if (!employee?.consent_given) {
      return res.status(403).json({ error: 'consent_not_recorded' });
    }
    const row = db.prepare(
      'SELECT image_jpg_base64, captured_at, updated_at FROM agent_snapshots WHERE employee_id=?'
    ).get(req.params.employeeId);
    if (!row || !row.image_jpg_base64) return res.status(404).json({ error: 'no_snapshot' });
    res.json(row);
  });

  app.get('/api/employees', (req, res) => {
    res.json(listDashboard(req.admin));
  });

  app.post('/api/agents/register', (req, res) => {
    const parsed = RegisterSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const payload = parsed.data;
    if (payload.employee_id !== req.agentEmployeeId) {
      return res.status(403).json({ error: 'employee_mismatch' });
    }
    const employee = db.prepare('SELECT * FROM employees WHERE id=?').get(payload.employee_id);
    if (!employee) return res.status(404).json({ error: 'employee_not_found' });
    seedAgent(db, {
      id: payload.agent_id,
      employee_id: payload.employee_id,
      computer_name: payload.computer_name,
      policy_json: payload.policy
    });
    const consentOk = !!employee.consent_given && !!payload.consent_confirmed;
    const response = {
      ok: true,
      consent_ok: consentOk,
      employee: { id: employee.id, name: employee.name },
      policy: payload.policy,
      server_time: nowIso()
    };
    broadcast({
      type: 'agent_registered',
      payload: {
        employee_id: payload.employee_id,
        agent_id: payload.agent_id,
        consent_ok: consentOk,
        time: response.server_time
      }
    }, payload.employee_id);
    res.json(response);
  });

  app.post('/api/events', (req, res) => {
    const parsed = StatusEventSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const event = parsed.data;
    if (event.employee_id !== req.agentEmployeeId) {
      return res.status(403).json({ error: 'employee_mismatch' });
    }
    const employee = db.prepare('SELECT * FROM employees WHERE id=?').get(event.employee_id);
    if (!employee) return res.status(404).json({ error: 'employee_not_found' });
    const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(event.agent_id);
    const policy = safeJson(agent?.policy_json) || {};
    const observedAt = event.observed_at || nowIso();
    const row = {
      id: uuidv4(),
      employee_id: event.employee_id,
      agent_id: event.agent_id,
      status: event.status,
      confidence: event.confidence,
      details_json: JSON.stringify(event.details || {}),
      computer_activity: event.computer_activity?.is_idle ? 'idle' : 'active',
      camera_available: event.camera_available ? 1 : 0,
      monitoring_active: event.monitoring_active ? 1 : 0,
      observed_at: observedAt,
      created_at: nowIso()
    };
    db.prepare(`
      INSERT INTO status_events (
        id, employee_id, agent_id, status, confidence, details_json,
        computer_activity, camera_available, monitoring_active, observed_at, created_at
      ) VALUES (
        @id, @employee_id, @agent_id, @status, @confidence, @details_json,
        @computer_activity, @camera_available, @monitoring_active, @observed_at, @created_at
      )
    `).run(row);
    db.prepare(`
      UPDATE agents
      SET last_seen_at=?, camera_available=?, monitoring_active=?, paused=?
      WHERE id=?
    `).run(
      observedAt,
      row.camera_available,
      row.monitoring_active,
      event.paused ? 1 : 0,
      event.agent_id
    );

    if (event.snapshot_jpg_base64 && policy.snapshot_storage) {
      db.prepare(`
        INSERT INTO agent_snapshots (
          agent_id, employee_id, image_jpg_base64, captured_at, updated_at
        ) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          image_jpg_base64=excluded.image_jpg_base64,
          captured_at=excluded.captured_at,
          updated_at=excluded.updated_at
      `).run(
        event.agent_id,
        event.employee_id,
        event.snapshot_jpg_base64,
        observedAt,
        nowIso()
      );
    }

    const alertResult = evaluateAlerts({ ...event, observed_at: observedAt }, policy);
    const payload = getEmployeeState(event.employee_id);
    broadcast({ type: 'status_update', payload }, event.employee_id);
    if (alertResult.openAlerts.length || alertResult.resolvedTypes.length) {
      broadcast({
        type: 'alerts_update',
        payload: {
          employee_id: event.employee_id,
          openAlerts: payload.openAlerts
        }
      }, event.employee_id);
    }
    res.json({
      ok: true,
      event_id: row.id,
      alerts_opened: alertResult.openAlerts.map((alert) => alert.type),
      alerts_resolved: alertResult.resolvedTypes
    });
  });

  app.get('/api/alerts', (req, res) => {
    const status = req.query.status || 'open';
    res.json(listAlerts(req.admin, status));
  });

  app.post('/api/alerts/:id/ack', requirePermission('ack_alerts'), (req, res) => {
    const alert = db.prepare(`
      SELECT a.*, e.name AS employee_name
      FROM alerts a JOIN employees e ON e.id=a.employee_id
      WHERE a.id=?
    `).get(req.params.id);
    if (!alert) return res.status(404).json({ error: 'not_found' });
    if (!canAckAlert(req.admin, alert)) return res.status(403).json({ error: 'forbidden' });
    const acknowledgedBy = req.body?.acknowledged_by || req.admin.username;
    const timestamp = nowIso();
    db.prepare(
      'UPDATE alerts SET acknowledged_at=?, acknowledged_by=? WHERE id=?'
    ).run(timestamp, acknowledgedBy, alert.id);
    const updated = db.prepare(`
      SELECT a.*, e.name AS employee_name
      FROM alerts a JOIN employees e ON e.id=a.employee_id
      WHERE a.id=?
    `).get(alert.id);
    broadcast({
      type: 'alert_ack',
      payload: {
        id: alert.id,
        employee_id: alert.employee_id,
        acknowledged_at: timestamp,
        acknowledged_by: acknowledgedBy
      }
    }, alert.employee_id);
    res.json({ ok: true, alert: { ...normalizeAlert(updated), employee_name: updated.employee_name } });
  });

  app.post('/api/employees/:id/consent', requirePermission('manage_consent'), (req, res) => {
    const consent = req.body?.consent ? 1 : 0;
    const result = db.prepare(
      'UPDATE employees SET consent_given=? WHERE id=?'
    ).run(consent, req.params.id);
    if (!result.changes) return res.status(404).json({ error: 'not_found' });
    broadcast({
      type: 'consent_update',
      payload: { employee_id: req.params.id, consent_given: !!consent }
    }, req.params.id);
    res.json({ ok: true });
  });

  app.get('/api/employees/:id/events', requirePermission('view_events'), (req, res) => {
    if (!canSeeEmployee(req.admin, req.params.id)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const rows = db.prepare(
      'SELECT * FROM status_events WHERE employee_id=? ORDER BY observed_at DESC LIMIT 100'
    ).all(req.params.id);
    res.json(rows.map(normalizeEvent));
  });

  wss.on('connection', (socket, request) => {
    const admin = adminFromRequest(request);
    if (!admin) {
      socket.close(4401, 'authentication_required');
      return;
    }
    socket.admin = admin;
    socket.send(JSON.stringify({
      type: 'snapshot',
      payload: { time: nowIso(), employees: listDashboard(admin) }
    }));
  });

  return { app, server, wss, db };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  const context = createApp();
  context.server.listen(PORT, () => {
    console.log(`EMS server listening on http://localhost:${PORT}`);
  });
}
