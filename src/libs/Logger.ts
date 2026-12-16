import logtail from '@logtail/pino';
import pino, { type DestinationStream } from 'pino';
import pretty from 'pino-pretty';

import { signals } from '@/libs/operations';

import { Env } from './Env';

let stream: DestinationStream;

if (process.env.DC_OTLP_ENDPOINT) {
  stream = { write() {} };
} else if (Env.LOGTAIL_SOURCE_TOKEN) {
  stream = pino.multistream([
    await logtail({
      sourceToken: Env.LOGTAIL_SOURCE_TOKEN,
      options: {
        sendLogsToBetterStack: true,
      },
    }),
    {
      stream: pretty(), // Prints logs to the console
    },
  ]);
} else {
  stream = pretty({
    colorize: true,
  });
}

export const logger = pino({ base: undefined, hooks: {
  logMethod(args, method, level) {
    if (!process.env.DC_OTLP_ENDPOINT) {
      return method.apply(this, args);
    }
    try {
      signals.dcSignal?.('application', level >= 50 ? 'error' : level >= 40 ? 'warning' : 'info');
    } catch {}
  },
} }, stream);
