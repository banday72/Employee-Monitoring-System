import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createApp } from '../server/index.js';

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ems-rbac-'));
  const context = createApp({ dbPath: path.join(directory, 'ems.db') });
  context.server.listen(0, '127.0.0.1');
  await once(context.server, 'listening');
  const { port } = context.server.address();
  t.after(async () => {
    await new Promise((resolve) => context.server.close(resolve));
    context.db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { base: `http://127.0.0.1:${port}` };
}

async function request(base, endpoint, options = {}) {
  const headers = {};
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.cookie) headers.cookie = options.cookie;
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = await fetch(`${base}${endpoint}`, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  const setCookie = response.headers.get('set-cookie');
  return {
    status: response.status,
    data,
    cookie: setCookie ? setCookie.split(';')[0] : null
  };
}

test('role permissions scope dashboard data and block privileged actions', async (t) => {
  const { base } = await setup(t);

  const adminLogin = await request(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  assert.equal(adminLogin.status, 200);
  assert.equal(adminLogin.data.admin.role, 'admin');
  assert.ok(adminLogin.data.admin.permissions.includes('manage_users'));

  const createUser = (username, role, employeeId) => request(base, '/api/admin/users', {
    method: 'POST',
    cookie: adminLogin.cookie,
    body: {
      username,
      password: 'StrongPass123',
      role,
      employee_id: employeeId,
      must_change_password: false
    }
  });

  assert.equal((await createUser('hr-user', 'hr')).status, 201);
  assert.equal((await createUser('manager-user', 'manager', 'emp-2')).status, 201);
  assert.equal((await createUser('network-user', 'networks')).status, 201);

  const assignManager = await request(base, '/api/employees/emp-3/manager', {
    method: 'PATCH',
    cookie: adminLogin.cookie,
    body: { manager_id: 'emp-2' }
  });
  assert.equal(assignManager.status, 200);

  const login = (username) => request(base, '/api/auth/login', {
    method: 'POST',
    body: { username, password: 'StrongPass123' }
  });

  const hrLogin = await login('hr-user');
  const managerLogin = await login('manager-user');
  const networkLogin = await login('network-user');
  assert.equal(hrLogin.status, 200);
  assert.equal(managerLogin.status, 200);
  assert.equal(networkLogin.status, 200);

  const managerEmployees = await request(base, '/api/employees', {
    cookie: managerLogin.cookie
  });
  assert.equal(managerEmployees.status, 200);
  assert.deepEqual(
    managerEmployees.data.map((item) => item.employee.id).sort(),
    ['emp-2', 'emp-3']
  );

  const networkEmployees = await request(base, '/api/employees', {
    cookie: networkLogin.cookie
  });
  assert.equal(networkEmployees.status, 200);
  const networkEmployee = networkEmployees.data.find((item) => item.employee.id === 'emp-1');
  assert.ok(networkEmployee);
  assert.equal(networkEmployee.employee.email, undefined);
  assert.equal(networkEmployee.snapshot, null);

  const snapshotDenied = await request(base, '/api/snapshots/emp-1', {
    cookie: networkLogin.cookie
  });
  assert.equal(snapshotDenied.status, 403);

  const managerConsentDenied = await request(base, '/api/employees/emp-1/consent', {
    method: 'POST',
    cookie: managerLogin.cookie,
    body: { consent: false }
  });
  assert.equal(managerConsentDenied.status, 403);

  const hrConsent = await request(base, '/api/employees/emp-1/consent', {
    method: 'POST',
    cookie: hrLogin.cookie,
    body: { consent: true }
  });
  assert.equal(hrConsent.status, 200);

  const hrUserCreateDenied = await request(base, '/api/admin/users', {
    method: 'POST',
    cookie: hrLogin.cookie,
    body: {
      username: 'blocked-user',
      password: 'StrongPass123',
      role: 'hr'
    }
  });
  assert.equal(hrUserCreateDenied.status, 403);
});

test('agent flow stays compatible and networks only see operational alerts', async (t) => {
  const { base } = await setup(t);

  const adminLogin = await request(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'admin', password: 'admin123' }
  });
  const networkCreate = await request(base, '/api/admin/users', {
    method: 'POST',
    cookie: adminLogin.cookie,
    body: {
      username: 'network-user',
      password: 'StrongPass123',
      role: 'networks',
      must_change_password: false
    }
  });
  assert.equal(networkCreate.status, 201);

  const agentLogin = await request(base, '/api/agent/login', {
    method: 'POST',
    body: { username: 'emp-2', password: 'emp123' }
  });
  assert.equal(agentLogin.status, 200);
  const token = agentLogin.data.token;

  const register = await request(base, '/api/agents/register', {
    method: 'POST',
    token,
    body: {
      agent_id: 'agent-test',
      employee_id: 'emp-2',
      computer_name: 'TEST-PC',
      consent_confirmed: true,
      policy: {
        monitoring_enabled: true,
        camera_enabled: true,
        snapshot_storage: false,
        alert_thresholds: {
          away_seconds: 300,
          idle_seconds: 300,
          phone_seconds: 180,
          sleeping_seconds: 180,
          repeat_window_seconds: 600
        }
      }
    }
  });
  assert.equal(register.status, 200);
  assert.equal(register.data.consent_ok, true);

  const event = await request(base, '/api/events', {
    method: 'POST',
    token,
    body: {
      agent_id: 'agent-test',
      employee_id: 'emp-2',
      status: 'camera_unavailable',
      confidence: 0.9,
      camera_available: false,
      monitoring_active: true,
      computer_activity: { idle_seconds: 0, is_idle: false },
      details: { reason: 'rbac_test' }
    }
  });
  assert.equal(event.status, 200);
  assert.ok(event.data.alerts_opened.includes('camera_unavailable'));

  const adminAlerts = await request(base, '/api/alerts?status=open', {
    cookie: adminLogin.cookie
  });
  assert.equal(adminAlerts.status, 200);
  const alert = adminAlerts.data.find((item) => (
    item.employee_id === 'emp-2' && item.type === 'camera_unavailable'
  ));
  assert.ok(alert);

  const networkLogin = await request(base, '/api/auth/login', {
    method: 'POST',
    body: { username: 'network-user', password: 'StrongPass123' }
  });
  const networkAlerts = await request(base, '/api/alerts?status=open', {
    cookie: networkLogin.cookie
  });
  assert.equal(networkAlerts.status, 200);
  assert.ok(networkAlerts.data.some((item) => item.id === alert.id));

  const ack = await request(base, `/api/alerts/${alert.id}/ack`, {
    method: 'POST',
    cookie: networkLogin.cookie,
    body: { acknowledged_by: 'network-user' }
  });
  assert.equal(ack.status, 200);

  const eventsDenied = await request(base, '/api/employees/emp-2/events', {
    cookie: networkLogin.cookie
  });
  assert.equal(eventsDenied.status, 403);
});
