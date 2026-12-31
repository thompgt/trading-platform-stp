import 'dotenv/config'
import { createApp, DEFAULT_ORIGINS } from './app.js'
import { openDatabase, initSchema } from './db/duckdb.js'
import { enableDefaultMetrics } from './metrics/registry.js'
import { createLifecycle } from './lifecycle.js'
import { createPostgres } from './db/postgres.js'
import { migrate } from './db/migrate.js'
import { loadConfig, ConfigError } from './config.js'
import { createLogger } from './lib/logger.js'
import { createEventBus } from './events/eventBus.js'
import { OutboxRelay } from './events/outboxRelay.js'
import { TOPICS } from './events/topics.js'
import { startTracing } from './tracing.js'
import { StpPipeline } from './pipeline/stpPipeline.js'
import { createQuotes } from './instruments/quotes.js'
import { DailyScheduler } from './daily/dailyRun.js'
import { setInteractionRecorder } from './agents/llmJson.js'
import { aiInteractionStore } from './stores/aiInteractionStore.js'
import { createTickStore } from './ticks/tickStore.js'
import { TickWriter } from './ticks/tickWriter.js'
import { fundNewAccounts } from './books/funding.js'

// Validate everything before opening a file handle or a socket. A misconfigured process that
// starts and looks healthy is worse than one that refuses to, so this exits non-zero with
// every problem listed at once rather than one restart per mistake.
let config
try {
  config = loadConfig(process.env, { defaultOrigins: DEFAULT_ORIGINS })
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(err.message)
    process.exit(78) // EX_CONFIG, the conventional exit code for a bad configuration
  }
  throw err
}

const logger = createLogger({ level: config.logLevel, format: config.logFormat })

// Node process metrics (CPU, memory, event-loop lag, GC) — started here rather than in
// createApp so importing the app under test doesn't install process-wide collectors.
enableDefaultMetrics()

const stopTracing = config.otlpEndpoint ? startTracing({ endpoint: config.otlpEndpoint }) : null

const db = openDatabase(config.dbPath)
await initSchema(db)

// The transactional store. Optional outside production, because the market-data, replay and
// analytics surfaces predate the order domain and still work without it — the order routes
// are the part that needs it, and they say so rather than the whole process refusing to boot.
let pg = null
if (config.databaseUrl) {
  pg = createPostgres({
    connectionString: config.databaseUrl,
    max: config.pgPoolMax,
    logger,
  })
  // Migrate before listening. A process that accepts traffic against a schema it has not
  // finished migrating will fail requests in ways that look like bugs in the routes.
  await migrate(pg, { logger })
  await fundNewAccounts(pg, config.paperStartingCashCents)
  setInteractionRecorder(aiInteractionStore(pg).record)
} else {
  logger.warn('DATABASE_URL is not set — the order domain is unavailable', {
    affected: '/api/orders',
  })
}

const quotes = pg ? createQuotes({ db, pg }) : null

// Where committed domain events go. The relay is what moves them there: without it the
// outbox fills and nothing downstream (the live blotter, settlement) ever hears of an order.
const eventBus = createEventBus({ type: config.eventBus, brokers: config.kafkaBrokers, logger })
try {
  await eventBus.ensureTopics(Object.values(TOPICS))
} catch (err) {
  // Not fatal: the relay keeps committed events and retries, and the OutboxBacklog alert
  // fires if the broker stays unreachable. Refusing to boot would also take down every
  // route that has nothing to do with events.
  logger.error('could not create event-bus topics; events will queue in the outbox', { err })
}
const relay = pg ? new OutboxRelay({ pg, eventBus, logger }) : null
relay?.start()
// Fills accepted orders and settles the fills. Its sweep starts at once, so work a previous
// process left half done is picked up even if the broker is down.
const pipeline = pg
  ? new StpPipeline({
      pg,
      eventBus,
      quotes,
      participation: config.fillParticipation,
      ...(config.marketHours ? {} : { isOpen: () => true }),
      logger,
    })
  : null
pipeline?.start().catch((err) => logger.error('pipeline could not subscribe; relying on its sweep', { err }))
// Copies fills and their quotes to the tick store, which nothing in the order path waits for.
const tickStore = pg ? createTickStore({ type: config.tickStore, db, url: config.questdbUrl, logger }) : null
const tickWriter = pg ? new TickWriter({ pg, eventBus, store: tickStore, logger }) : null
tickWriter?.start().catch((err) => logger.error('tick writer could not subscribe; relying on its catch-up', { err }))
// Refreshes prices and closes the books after each session, catching up now if one was missed.
const scheduler = pg ? new DailyScheduler({ pg, db, quotes, benchmark: config.benchmark, logger }) : null
if (config.dailyClose) scheduler?.start()
logger.info('event bus ready', { type: config.eventBus, outboxRelay: Boolean(relay) })

// Installed before the listener exists: a crash during boot should still close the database.
// Closers run in order: stop the relay first (letting a sweep in flight commit), then the bus
// it publishes to, then the database both of them read.
// Set once the app exists; its live-stream subscriptions are released before the bus closes.
let streamHub = null

const lifecycle = createLifecycle({
  db,
  extraClosers: [
    ...(relay ? [() => relay.stop()] : []),
    ...(pipeline ? [() => pipeline.stop()] : []),
    ...(tickWriter ? [() => tickWriter.stop(), () => tickStore.close()] : []),
    ...(scheduler ? [() => scheduler.stop()] : []),
    () => streamHub?.close(),
    () => eventBus.close(),
    ...(pg ? [() => pg.close()] : []),
    ...(stopTracing ? [stopTracing] : []),
  ],
  drainMs: config.drainMs,
  shutdownTimeoutMs: config.shutdownTimeoutMs,
  log: {
    log: (msg) => logger.info(msg),
    error: (msg, err) => logger.error(msg, { err }),
  },
})
lifecycle.install()

const app = createApp(db, {
  apiKey: config.apiKey,
  corsOrigins: config.corsOrigins,
  jsonLimit: config.jsonLimit,
  trustProxy: config.trustProxy,
  isDraining: lifecycle.isDraining,
  logger,
  pg,
  quotes,
  orderLimits: config.orderLimits,
  benchmark: config.benchmark,
  scheduler,
  eventBus,
  tickStore,
})
streamHub = app.locals.streamHub
// Subscribe now rather than on the first browser. A new Kafka consumer group starts at the
// latest offset only once its partitions are assigned, a few seconds after joining, and
// anything published in that window is never delivered — so joining lazily dropped the
// first events every client should have seen.
streamHub?.start().catch((err) => logger.error('live event stream could not subscribe', { err }))

const server = app.listen(config.port, () => {
  logger.info('backend listening', {
    port: config.port,
    dbPath: config.dbPath,
    corsOrigins: config.corsOrigins,
    env: config.nodeEnv,
    metrics: `http://localhost:${config.port}/metrics`,
  })
  if (config.generatedKey) {
    // Deliberately on the console rather than the structured log: it is a one-time
    // instruction to the operator watching the terminal, not an event worth shipping.
    console.log(
      `\nNo API_KEY set — generated one for this run:\n  API_KEY=${config.generatedKey}\n` +
        `Put it in backend/.env and as VITE_API_KEY in frontend/.env to keep it across restarts.\n`,
    )
  } else {
    logger.info('API key authentication enabled (API_KEY from the environment)')
  }
})

lifecycle.attach(server)

// A port already in use is the everyday startup failure, and Node's default for it is an
// unhandled 'error' event. Name it, then leave through the same shutdown path as anything else.
server.on('error', (err) => {
  if (err?.code === 'EADDRINUSE') {
    logger.error('port already in use; set PORT (and DUCKDB_PATH) to move', { port: config.port })
  } else {
    logger.error('HTTP server error', { err })
  }
  lifecycle.shutdown('listen-error', 1)
})
