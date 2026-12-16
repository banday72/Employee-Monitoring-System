import { z } from 'zod';

export const RegisterSchema = z.object({
  agent_id: z.string().min(1),
  employee_id: z.string().min(1),
  computer_name: z.string().optional().default(''),
  agent_version: z.string().optional().default('dev'),
  consent_confirmed: z.boolean().optional().default(false),
  policy: z.object({
    monitoring_enabled: z.boolean().default(true),
    camera_enabled: z.boolean().default(true),
    snapshot_storage: z.boolean().default(false),
    alert_thresholds: z.object({
      away_seconds: z.number().int().min(10).default(300),
      idle_seconds: z.number().int().min(10).default(300),
      phone_seconds: z.number().int().min(10).default(120),
      sleeping_seconds: z.number().int().min(10).default(60),
      repeat_window_seconds: z.number().int().min(30).default(600)
    }).default({})
  }).default({})
});

export const StatusEventSchema = z.object({
  agent_id: z.string().min(1),
  employee_id: z.string().min(1),
  status: z.enum([
    'working_present',
    'temporarily_looking_away',
    'possibly_using_mobile_phone',
    'possibly_sleeping',
    'away_from_desk',
    'no_person_detected',
    'computer_idle',
    'camera_unavailable'
  ]),
  confidence: z.number().min(0).max(1),
  observed_at: z.string().datetime().optional(),
  camera_available: z.boolean().optional().default(true),
  monitoring_active: z.boolean().optional().default(true),
  paused: z.boolean().optional().default(false),
  computer_activity: z.object({
    idle_seconds: z.number().min(0).default(0),
    active_window: z.string().optional().default(''),
    active_app: z.string().optional().default(''),
    is_idle: z.boolean().optional().default(false)
  }).default({idle_seconds:0, active_window:'', active_app:'', is_idle:false}),
  details: z.object({
    reason: z.string().optional(),
    face_detected: z.boolean().optional(),
    eyes_closed_ratio: z.number().optional(),
    looking_away_ratio: z.number().optional(),
    phone_detected_ratio: z.number().optional(),
    consecutive_observations: z.number().int().optional(),
    fps: z.number().optional(),
    active_window: z.string().optional(),
    active_app: z.string().optional()
  }).default({}),
  snapshot_jpg_base64: z.string().max(300000).optional()
});

export const EmployeeLoginSchema = z.object({
  username: z.string().min(1),
  password: z.string().min(1)
});

export const EmployeeTestEventSchema = z.object({
  status: StatusEventSchema.shape.status,
  confidence: z.number().min(0).max(1).default(0.8),
  observations: z.number().int().min(1).max(20).default(6),
  duration_seconds: z.number().int().min(5).max(600).default(45),
  idle_seconds: z.number().min(0).default(0)
});
