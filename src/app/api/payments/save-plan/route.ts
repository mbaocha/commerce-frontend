import { NextResponse } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { db } from '@/libs/DB';
import { organizationsSchema, paymentSettingsSchema } from '@/models/Schema';
import { eq } from 'drizzle-orm';

export async function POST(req: Request) {
  try {
    const { userId, orgId } = await auth();
    console.log('[save-plan] auth:', { userId, orgId });
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized (no userId)' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const plan = body?.plan as string | undefined;
    console.log('[save-plan] body:', body);

    if (!plan) {
      return NextResponse.json({ error: 'Plan is required' }, { status: 400 });
    }

    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      console.warn('[save-plan] No organization for userId');
      return NextResponse.json({ error: 'Organization not found for user' }, { status: 404 });
    }
    console.log('[save-plan] organization:', organization);

    const [existing] = await db
      .select()
      .from(paymentSettingsSchema)
      .where(eq(paymentSettingsSchema.organizationId, organization.id))
      .limit(1);

    if (existing) {
      console.log('[save-plan] updating existing payment_settings id:', existing.id);
      await db
        .update(paymentSettingsSchema)
        .set({ plan, updatedAt: new Date() })
        .where(eq(paymentSettingsSchema.organizationId, organization.id));
    } else {
      console.log('[save-plan] inserting new payment_settings');
      await db
        .insert(paymentSettingsSchema)
        .values({ organizationId: organization.id, plan, provider: 'stripe' });
    }

    return NextResponse.json({ success: true, organizationId: organization.id, plan });
  } catch (error) {
    console.error('save-plan error:', error);
    return NextResponse.json({ error: 'Failed to save plan' }, { status: 500 });
  }
}


