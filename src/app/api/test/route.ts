import { NextResponse } from 'next/server';

import { seedTestAppointmentData } from '@/app/actions/seed-test-data';

export async function GET() {
  return NextResponse.json({ message: 'API is working!' });
}

export async function POST() {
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
