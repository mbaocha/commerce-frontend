import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from 'node:https';

import { defaultTextMapGetter, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { Resource } from '@opentelemetry/resources';
import { BatchLogRecordProcessor, LoggerProvider } from '@opentelemetry/sdk-logs';
import { MeterProvider, PeriodicExportingMetricReader } from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, BatchSpanProcessor, ParentBasedSampler, TraceIdRatioBasedSampler } from '@opentelemetry/sdk-trace-base';
import { Client, Pool } from 'pg';

import { trustedServiceHeader } from './internalAuth';
import { signals } from './operations';

function safely(fn: () => void) {
  try {
    fn();
  } catch { /* drop the observation */ }
}

export function serviceIdentity() {
  const identity: Record<string, string> = { 'service.name': 'commerce' };
  const image = process.env.DC_SERVICE_IMAGE?.split('@').pop() ?? 'local';
  const release = process.env.DC_RELEASE_ID ?? 'local';
  const environment = process.env.DC_ENVIRONMENT ?? 'local';
  if (/^(?:sha256:[a-f0-9]{64}|local)$/.test(image)) {
    identity['service.version'] = image;
  }
  if (/^(?:[a-f0-9]{64}|local|fixture-\d{1,10})$/.test(release)) {
    identity['release.id'] = release;
  }
  if (/^(?:production|fixture|local)$/.test(environment)) {
    identity['deployment.environment.name'] = environment;
  }
  return identity;
}

let runJob: ((fn: () => Promise<void>) => Promise<void>) | undefined;
export async function observeRecovery(fn: () => Promise<void>) {
  safely(() => {
    registerTelemetry(true);
  });
  return runJob ? runJob(fn) : fn();
}

export function registerTelemetry(cli = false) {
  if (signals.dcSignal) {
    return;
  }
  const base = process.env.DC_OTLP_ENDPOINT;
  const token = process.env.DC_OTLP_TOKEN;
  if (base !== 'https://collector-commerce:4318' || !token || !/^[a-f0-9]{64}$/.test(token)) {
    return;
  }
  const config = (signal: string) => ({
    url: `${base}/v1/${signal}`,
    headers: { Authorization: `Bearer ${token}` },
    httpAgentOptions: { ca: readFileSync(process.env.DC_OTLP_CA!) },
    timeoutMillis: 2000,
    concurrencyLimit: 1,
  });
  const identity = serviceIdentity();
  const resource = new Resource(identity);
  const batch = { maxQueueSize: 512, maxExportBatchSize: 64, scheduledDelayMillis: 5000 };
  // Dedicated SDK scope avoids exporting Next's raw URL, DB and exception attributes.
  const contexts = new AsyncLocalStorageContextManager().enable();
  const provider = new BasicTracerProvider({
    resource,
    sampler: new ParentBasedSampler({
      root: new TraceIdRatioBasedSampler(process.env.DC_ENVIRONMENT === 'fixture' ? 1 : 0.1),
    }),
  });
  provider.addSpanProcessor(new BatchSpanProcessor(new OTLPTraceExporter(config('traces')), batch));
  const tracer = provider.getTracer('dialogcart');
  const logs = new LoggerProvider({ resource });
  logs.addLogRecordProcessor(new BatchLogRecordProcessor(new OTLPLogExporter(config('logs')), batch));
  const logger = logs.getLogger('dialogcart');
  const metrics = new MeterProvider({
    resource: new Resource({ 'service.name': 'commerce' }),
    readers: [new PeriodicExportingMetricReader({
      exporter: new OTLPMetricExporter(config('metrics')),
      exportIntervalMillis: 15000,
    })],
  });
  const meter = metrics.getMeter('dialogcart');
  const events = meter.createCounter('dc_events');
  const latency = meter.createHistogram('dc_duration_ms');
  const pool = meter.createGauge('dc_pool');
  const drops = meter.createCounter('dc_drops');
  let writable = true;
  let queued = 0;
  function emit(operation: string, outcome: string, org?: number, booking?: number, route = 'other', context = contexts.active(), duration?: number) {
    const attrs = { operation, outcome, route };
    events.add(1, attrs);
    const timing = duration === undefined ? {} : { duration_ms: duration };
    const key = process.env.DC_REFERENCE_KEY;
    const reference = org && booking && key && /^[a-f0-9]{64}$/.test(key)
      ? { reference: createHmac('sha256', Buffer.from(key, 'hex'))
          .update(JSON.stringify(['booking', String(org), String(booking)])).digest('hex').slice(0, 32) }
      : {};
    const severityText = ['failed', 'error', 'unknown', '5xx'].includes(outcome) ? 'ERROR' : outcome === 'warning' ? 'WARN' : 'INFO';
    const ids = trace.getSpanContext(context);
    if (queued >= 256) {
      drops.add(1);
      return;
    }
    queued++;
    const time = Date.now();
    setImmediate(() => {
      queued--;
      safely(() => {
        logger.emit({ body: operation, attributes: { ...attrs, ...timing, ...reference }, context, severityText, timestamp: time });
        if (cli || !writable) {
          return;
        }
        writable = process.stdout.write(`${JSON.stringify({ ...identity, ...attrs, ...timing, ...reference, severity: severityText, time: new Date(time).toISOString(), trace_id: ids?.traceId, span_id: ids?.spanId })}\n`);
        if (!writable) {
          process.stdout.once('drain', () => {
            writable = true;
          });
        }
      });
    });
  }
  signals.dcSignal = emit;
  const propagator = new W3CTraceContextPropagator();
  function begin(operation: string, route: string, parent = contexts.active()) {
    const start = performance.now();
    const span = tracer.startSpan(operation, {
      kind: operation === 'recovery' ? SpanKind.INTERNAL : operation === 'request' ? SpanKind.SERVER : SpanKind.CLIENT,
      attributes: { route },
    }, parent);
    const ctx = trace.setSpan(parent, span);
    let ended = false;
    return { ctx, end(outcome: string) {
      if (ended) {
        return;
      }
      ended = true;
      safely(() => {
        const elapsed = performance.now() - start;
        latency.record(elapsed, { operation, outcome, route });
        span.setAttribute('outcome', outcome);
        if (outcome === 'failed' || outcome === '5xx') {
          span.setStatus({ code: SpanStatusCode.ERROR });
        }
        const keep = span.isRecording() || operation === 'request' || !['ok', '2xx'].includes(outcome);
        span.end();
        if (!keep) {
          events.add(1, { operation, route, outcome });
          return;
        }
        emit(operation, outcome, undefined, undefined, route, ctx, elapsed);
      });
    } };
  }
  // Start before Next dispatch. Do not change headers or the Stripe request stream.
  const original = Server.prototype.emit;
  Server.prototype.emit = function (event: string | symbol, ...args: any[]) {
    const dispatch = () => Reflect.apply(original, this, [event, ...args]);
    if (event !== 'request') {
      return dispatch();
    }
    let ctx = ROOT_CONTEXT;
    safely(() => {
      const req: IncomingMessage = args[0];
      const res: ServerResponse = args[1];
      const path = req.url?.split('?')[0] ?? '';
      const route = path === '/api/health'
        ? 'health'
        : path === '/api/internal/payments/webhook'
          ? 'webhook'
          : path.startsWith('/api/internal/') ? 'internal' : 'other';
      const parent = route === 'internal' && trustedServiceHeader(req.headers['x-internal-service-key'])
        ? propagator.extract(ROOT_CONTEXT, { traceparent: req.headers.traceparent }, defaultTextMapGetter)
        : ROOT_CONTEXT;
      const request = begin('request', route, parent);
      ctx = request.ctx;
      res.once('finish', () => request.end(`${Math.floor(res.statusCode / 100)}xx`));
      res.once('close', () => request.end('failed'));
    });
    return contexts.with(ctx, dispatch);
  };
  // Observe completion without reading SQL, values, request bodies or provider URLs.
  function instrument(query: (...args: any[]) => unknown, operation: string) {
    return function (this: unknown, ...args: any[]) {
      let db: ReturnType<typeof begin> | undefined;
      safely(() => {
        db = begin(operation, 'postgres');
      });
      const callback = args.at(-1);
      if (typeof callback === 'function') {
        args[args.length - 1] = function (this: unknown, ...values: any[]) {
          db?.end(values[0] ? 'failed' : 'ok');
          return callback.apply(this, values);
        };
      }
      try {
        const result = Reflect.apply(query, this, args);
        if (result instanceof Promise) {
          result.then(() => db?.end('ok'), () => db?.end('failed'));
        }
        return result;
      } catch (error) {
        db?.end('failed');
        throw error;
      }
    };
  }
  Client.prototype.query = instrument(Client.prototype.query, 'database') as typeof Client.prototype.query;
  Pool.prototype.connect = instrument(Pool.prototype.connect, 'pool') as typeof Pool.prototype.connect;

  // Stripe uses node:https. Only observe active work, excluding SDK transport.
  subscribe('http.client.request.start', (msg: any) => safely(() => {
    if (!trace.getSpanContext(contexts.active()) || msg.request.host === 'collector-commerce') {
      return;
    }
    const child = begin('dependency', 'external');
    msg.request.once('response', (res: IncomingMessage) => child.end(`${Math.floor((res.statusCode ?? 500) / 100)}xx`));
    msg.request.once('close', () => child.end('failed'));
  }));
  const pending = new WeakMap<object, ReturnType<typeof begin>>();
  subscribe('undici:request:create', (msg: any) => safely(() => {
    pending.set(msg.request, begin('dependency', 'external'));
  }));
  for (const suffix of ['headers', 'error']) {
    subscribe(`undici:request:${suffix}`, (msg: any) => safely(() => {
      pending.get(msg.request)?.end(msg.response ? `${Math.floor(msg.response.statusCode / 100)}xx` : 'failed');
      pending.delete(msg.request);
    }));
  }
  const sample = () => safely(() => {
    const db = signals.dcPool;
    if (!db) {
      return;
    }
    for (const [state, value] of Object.entries(db())) {
      pool.record(value, { state });
    }
  });
  setInterval(sample, 15000).unref();
  const flush = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await Promise.allSettled([provider.forceFlush(), metrics.forceFlush(), logs.forceFlush()]);
  };
  process.once('beforeExit', () => {
    void flush().catch(() => {});
  });
  if (cli) {
    runJob = async (fn) => {
      let job: ReturnType<typeof begin> | undefined;
      safely(() => {
        job = begin('recovery', 'other', ROOT_CONTEXT);
      });
      if (!job) {
        return fn();
      }
      try {
        await contexts.with(job.ctx, fn);
        job.end('ok');
      } catch (error) {
        job.end('failed');
        throw error;
      } finally {
        await flush().catch(() => {});
      }
    };
  }
  return flush;
}
