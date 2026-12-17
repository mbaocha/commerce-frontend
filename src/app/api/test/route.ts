import { NextResponse } from 'next/server';

import { seedTestAppointmentData } from '@/app/actions/seed-test-data';
import { fail } from '@/libs/http/responses';

export async function GET() {
  if (process.env.NODE_ENV !== 'development') {
    return fail('Not found', 404);
  }
  return NextResponse.json({ message: 'API is working!' });
}

export async function POST() {
  if (process.env.NODE_ENV !== 'development') {
    return fail('Not found', 404);
  }
  try {
    const result = await seedTestAppointmentData();

    if (result.success) {
      return NextResponse.json(result, { status: 200 });
    }

    return NextResponse.json(result, { status: 400 });
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      },
      { status: 500 },
    );
  }
}
