import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'test', 'production').default('development'),
  PORT: Joi.number().port().default(3000),
  DATABASE_URL: Joi.string().required(),
  /** Optional separate MySQL for hist_* / identity_* (Cricsheet). Empty = use DATABASE_URL. */
  HISTORY_DATABASE_URL: Joi.string().allow('').default(''),
  REDIS_HOST: Joi.string().default('127.0.0.1'),
  REDIS_PORT: Joi.number().port().default(6379),
  REDIS_PASSWORD: Joi.string().allow('').optional(),
  LATIYAL_API_URL: Joi.string().uri().default('https://api.latiyalinfotech.com/apiv5'),
  LATIYAL_API_TOKEN: Joi.string().allow('').optional(),
  LATIYAL_IDLE_INTERVAL_MS: Joi.number().integer().min(500).default(60000),
  LATIYAL_LIVE_INTERVAL_MS: Joi.number().integer().min(500).default(1000),
  LATIYAL_ACTIVE_INTERVAL_MS: Joi.number().integer().min(500).default(700),
  LATIYAL_LIST_INTERVAL_MS: Joi.number().integer().min(0).default(15000),
  LATIYAL_MAX_CALLS_PER_HOUR: Joi.number().integer().min(0).default(0),
  LATIYAL_TIMEOUT_MS: Joi.number().integer().min(500).max(60000).default(8000),
  LATIYAL_MAX_RETRIES: Joi.number().integer().min(0).max(5).default(1),
  LATIYAL_ON_DEMAND_MAX_CALLS_PER_HOUR: Joi.number().integer().min(0).default(0),
  LIVE_SCORE_WORKER_ENABLED: Joi.boolean().default(true),
  RATE_LIMIT_PER_MINUTE: Joi.number().integer().min(10).default(600),
  RATE_LIMIT_BURST_PER_SECOND: Joi.number().integer().min(1).default(20),
  FIREBASE_PROJECT_ID: Joi.string().allow('').optional(),
  FIREBASE_CLIENT_EMAIL: Joi.string().allow('').optional(),
  FIREBASE_PRIVATE_KEY: Joi.string().allow('').optional(),
  JWT_SECRET: Joi.string()
    .required()
    .when('NODE_ENV', { is: 'production', then: Joi.string().min(32), otherwise: Joi.string().min(16) }),
  JWT_EXPIRES_IN: Joi.string().default('8h'),
  ADMIN_EMAIL: Joi.string().email().allow('').optional(),
  ADMIN_INITIAL_PASSWORD: Joi.string().allow('').optional(),
  CORS_ORIGIN: Joi.string().default('*'),
  METRICS_TOKEN: Joi.string()
    .allow('')
    .optional()
    .when('NODE_ENV', { is: 'production', then: Joi.string().allow('').min(32) }),
  SWAGGER_ENABLED: Joi.boolean().default(true),
  AI_ENABLED: Joi.boolean().default(false),
  LLM_PROVIDER: Joi.string().valid('mock', 'openai-compatible').default('mock'),
  LLM_BASE_URL: Joi.string().allow('').default(''),
  LLM_API_KEY: Joi.string().allow('').default(''),
  LLM_MODEL: Joi.string().allow('').max(64).default(''),
  LLM_TIMEOUT_MS: Joi.number().integer().min(1000).max(120000).default(20000),
  LLM_MAX_OUTPUT_TOKENS: Joi.number().integer().min(64).max(4096).default(600),
  LLM_COST_PER_1K_INPUT_TOKENS: Joi.number().min(0).default(0),
  LLM_COST_PER_1K_OUTPUT_TOKENS: Joi.number().min(0).default(0),
  AI_DAILY_TOKEN_BUDGET: Joi.number().integer().min(0).default(0),
  AI_MAX_CONCURRENT: Joi.number().integer().min(1).max(100).default(4),
  // High ceilings so load tests can raise limits; production should keep low values.
  AI_REQUESTS_PER_DEVICE_PER_MINUTE: Joi.number().integer().min(1).max(100000).default(5),
  AI_REQUESTS_PER_DEVICE_PER_DAY: Joi.number().integer().min(1).max(1000000).default(50),
  AI_REQUESTS_PER_IP_PER_MINUTE: Joi.number().integer().min(1).max(100000).default(20),
  // Below nginx proxy_read_timeout (30 s in deploy/nginx), so clients get AI_TIMEOUT rather than a 504 page.
  AI_REQUEST_TIMEOUT_MS: Joi.number().integer().min(2000).max(300000).default(25000),
  AI_HISTORY_ENABLED: Joi.boolean().default(false),
  /** When true, store Ask question text for team training (admin list). Off by default for privacy. */
  AI_LOG_QUESTIONS: Joi.boolean().default(false),
  /** When logging is on, auto-save strong re-answers for Needs-review asks (repeat questions). */
  AI_AUTO_LEARN: Joi.boolean().default(true),
  /**
   * Local intent classifier (llama.cpp Qwen on 127.0.0.1). Off = deterministic planner only.
   * Does not replace LLM_PROVIDER; keep LLM_PROVIDER=mock so facts still come from tools.
   */
  AI_INTENT_CLASSIFIER: Joi.string().valid('off', 'local').default('off'),
  AI_LOCAL_MODEL_URL: Joi.string().allow('').default(''),
  AI_LOCAL_MODEL_NAME: Joi.string().allow('').max(64).default(''),
  AI_LOCAL_MODEL_TIMEOUT_MS: Joi.number().integer().min(500).max(60000).default(5000),
  AI_INTENT_MIN_CONFIDENCE: Joi.number().min(0).max(1).default(0.45),
  AI_INTENT_MAX_OUTPUT_TOKENS: Joi.number().integer().min(32).max(256).default(120),
  /**
   * Max concurrent local classifier calls per API process.
   * Keep ≤ llama-server -np (production llama-qwen uses -np 1 after RAM trim).
   */
  AI_INTENT_MAX_CONCURRENT: Joi.number().integer().min(1).max(4).default(1),
  /** Cloudflare R2 (S3-compatible) for admin ad image uploads. Bucket name defaults to "ads". */
  R2_ACCOUNT_ID: Joi.string().allow('').default(''),
  R2_ACCESS_KEY_ID: Joi.string().allow('').default(''),
  R2_SECRET_ACCESS_KEY: Joi.string().allow('').default(''),
  R2_BUCKET_ADS: Joi.string().allow('').default('ads'),
  /** Public base URL for objects (r2.dev subdomain or custom domain), no trailing slash. */
  R2_PUBLIC_BASE_URL: Joi.string().allow('').default(''),
  /** Razorpay Pro checkout. Leave empty to disable order creation (status still works). */
  RAZORPAY_KEY_ID: Joi.string().allow('').default(''),
  RAZORPAY_KEY_SECRET: Joi.string().allow('').default(''),
  /** Razorpay plan ids from the dashboard (plan_…). Stored on the purchase; amounts are fixed in code. */
  RAZORPAY_PLAN_6M_ID: Joi.string().allow('').default(''),
  RAZORPAY_PLAN_1Y_ID: Joi.string().allow('').default(''),
})
  .unknown(true)
  .prefs({ abortEarly: false, convert: true });
