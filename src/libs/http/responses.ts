import { NextResponse } from 'next/server';

type JsonSerializable = Record<string, unknown> | Array<unknown> | string | number | boolean | null;

const defaultBody = {
  data: null as JsonSerializable,
  message: null as string | null,
};

function buildBody(overrides: Partial<typeof defaultBody> & { success: boolean }) {
  return {
    success: overrides.success,
    data: overrides.data ?? defaultBody.data,
    message: overrides.message ?? defaultBody.message,
  };
}

export function ok(data: JsonSerializable, status = 200, message: string | null = null) {
  return NextResponse.json(buildBody({ success: true, data, message }), { status });
}

export function fail(message: string, status = 400, data: JsonSerializable = null) {
  return NextResponse.json(buildBody({ success: false, message, data }), { status });
}

export function error(err: unknown, status = 500, message = 'Unexpected error') {
  const derivedMessage = err instanceof Error ? err.message : message;
  return NextResponse.json(buildBody({ success: false, message: derivedMessage }), { status });
}
