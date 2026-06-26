// src/app/api/auth/[...clerk]/route.ts
// This route is handled by Clerk's middleware automatically
// In Clerk v6 with Next.js App Router, the middleware handles all /api/auth routes
// This file can be empty or removed - Clerk middleware handles the routing
// If you keep this file, it should just pass through to the middleware
import { NextRequest, NextResponse } from 'next/server';

export async function GET(request: NextRequest) {
  // Clerk middleware handles this - just pass through
  return NextResponse.next();
}

export async function POST(request: NextRequest) {
  // Clerk middleware handles this - just pass through
  return NextResponse.next();
}
