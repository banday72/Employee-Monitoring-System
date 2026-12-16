import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

export function verifyPassword(password, salt, expected) {
  try {
    const actual = crypto.scryptSync(password, salt, 64).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
  } catch {
    return false;
  }
}

export function openDb(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS employees (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      role TEXT,
      department TEXT,
      consent_given INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'admin',
      must_change_password INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS employee_users (
      employee_id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      password_salt TEXT NOT NULL,
      must_change_password INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      last_login_at TEXT,
      FOREIGN KEY(employee_id) REFERENCES employees(id)
    );
    CREATE TABLE IF NOT EXISTS agents (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      computer_name TEXT,
      last_seen_at TEXT,
      camera_available INTEGER DEFAULT 0,
      monitoring_active INTEGER DEFAULT 0,
      paused INTEGER DEFAULT 0,
      policy_json TEXT,
      FOREIGN KEY(employee_id) REFERENCES employees(id)
    );
    CREATE TABLE IF NOT EXISTS agent_snapshots (
      agent_id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      image_jpg_base64 TEXT,
      captured_at TEXT,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(employee_id) REFERENCES employees(id)
    );
    CREATE TABLE IF NOT EXISTS status_events (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      agent_id TEXT,
      status TEXT NOT NULL,
      confidence REAL NOT NULL,
      details_json TEXT,
      computer_activity TEXT,
      camera_available INTEGER,
      monitoring_active INTEGER,
      observed_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(employee_id) REFERENCES employees(id)
    );
    CREATE TABLE IF NOT EXISTS alerts (
      id TEXT PRIMARY KEY,
      employee_id TEXT NOT NULL,
      agent_id TEXT,
      type TEXT NOT NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      confidence REAL,
      status TEXT NOT NULL DEFAULT 'open',
      started_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resolved_at TEXT,
      acknowledged_at TEXT,
      acknowledged_by TEXT,
      metadata_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_status_emp_time ON status_events(employee_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_alerts_emp_status ON alerts(employee_id, status);
  `);

  const employeeColumns = db.prepare('PRAGMA table_info(employees)').all();
  if (!employeeColumns.some((column) => column.name === 'manager_id')) {
    db.exec('ALTER TABLE employees ADD COLUMN manager_id TEXT');
  }
  const adminColumns = db.prepare('PRAGMA table_info(admin_users)').all();
  if (!adminColumns.some((column) => column.name === 'employee_id')) {
    db.exec('ALTER TABLE admin_users ADD COLUMN employee_id TEXT');
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_employees_manager ON employees(manager_id);
    CREATE INDEX IF NOT EXISTS idx_admin_users_role ON admin_users(role);
  `);

  const alertsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='alerts'").get();
  if (alertsTable && alertsTable.sql && alertsTable.sql.includes('UNIQUE')) {
    db.pragma('foreign_keys = OFF');
    db.transaction(() => {
      db.exec(`
        ALTER TABLE alerts RENAME TO alerts_old;
        CREATE TABLE alerts (
          id TEXT PRIMARY KEY,
          employee_id TEXT NOT NULL,
          agent_id TEXT,
          type TEXT NOT NULL,
          severity TEXT NOT NULL,
          message TEXT NOT NULL,
          confidence REAL,
          status TEXT NOT NULL DEFAULT 'open',
          started_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          resolved_at TEXT,
          acknowledged_at TEXT,
          acknowledged_by TEXT,
          metadata_json TEXT
        );
        INSERT INTO alerts (id,employee_id,agent_id,type,severity,message,confidence,status,started_at,last_seen_at,resolved_at,acknowledged_at,acknowledged_by,metadata_json)
          SELECT id,employee_id,agent_id,type,severity,message,confidence,status,started_at,last_seen_at,resolved_at,acknowledged_at,acknowledged_by,metadata_json FROM alerts_old;
        DROP TABLE alerts_old;
      `);
    })();
    db.pragma('foreign_keys = ON');
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_alerts_open_unique ON alerts(employee_id,type) WHERE status='open';");

  const now = new Date().toISOString();
  const adminCount = db.prepare("SELECT COUNT(*) as c FROM admin_users WHERE username='admin'").get().c;
  if (adminCount === 0) {
    const { salt, hash } = hashPassword('admin123');
    db.prepare('INSERT INTO admin_users (id,username,password_hash,password_salt,role,must_change_password,created_at) VALUES (?,?,?,?,?,?,?)')
      .run('admin-1', 'admin', hash, salt, 'admin', 1, now);
  }

  const count = db.prepare('SELECT COUNT(*) as c FROM employees').get().c;
  if (count === 0) {
    const ins = db.prepare('INSERT INTO employees (id,name,email,role,department,consent_given,created_at) VALUES (?,?,?,?,?,?,?)');
    ins.run('emp-1','Alex Morgan','alex.morgan@example.com','Software Engineer','Engineering',1,now);
    ins.run('emp-2','Sam Lee','sam.lee@example.com','Support Specialist','Support',1,now);
    ins.run('emp-3','Jordan Patel','jordan.patel@example.com','Analyst','Operations',0,now);
  }

  const seedCount = db.prepare("SELECT COUNT(*) as c FROM employees WHERE id LIKE 'emp-%'").get().c;
  if (seedCount < 100) {
    const roles = ['Software Engineer','Support Specialist','Analyst','QA Engineer','Designer','HR Executive','Finance Associate','Operations Manager'];
    const departments = ['Engineering','Support','Operations','Design','HR','Finance'];
    const ins = db.prepare('INSERT OR IGNORE INTO employees (id,name,email,role,department,consent_given,created_at) VALUES (?,?,?,?,?,?,?)');
    const seed = db.transaction(() => {
      for (let i = 4; i <= 100; i++) {
        const id = `emp-${i}`;
        const name = `Employee ${String(i).padStart(3, '0')}`;
        const email = `employee${String(i).padStart(3, '0')}@example.com`;
        ins.run(id, name, email, roles[i % roles.length], departments[i % departments.length], 1, now);
      }
    });
    seed();
  }

  const empUserCount = db.prepare('SELECT COUNT(*) as c FROM employee_users').get().c;
  if (empUserCount < 100) {
    const insUser = db.prepare('INSERT OR IGNORE INTO employee_users (employee_id,username,password_hash,password_salt,must_change_password,created_at) VALUES (?,?,?,?,?,?)');
    const seedUsers = db.transaction(() => {
      for (let i = 1; i <= 100; i++) {
        const id = `emp-${i}`;
        const { salt, hash } = hashPassword('emp123');
        insUser.run(id, id, hash, salt, 1, now);
      }
    });
    seedUsers();
  }
  return db;
}

export function seedAgent(db, {id, employee_id, computer_name, policy_json}) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO agents (id,employee_id,computer_name,last_seen_at,camera_available,monitoring_active,paused,policy_json)
    VALUES (@id,@employee_id,@computer_name,@now,0,0,0,@policy_json)
    ON CONFLICT(id) DO UPDATE SET computer_name=excluded.computer_name, last_seen_at=excluded.last_seen_at, policy_json=excluded.policy_json`)
    .run({id, employee_id, computer_name, now, policy_json: JSON.stringify(policy_json||{})});
}
