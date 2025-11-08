import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { db } from '@/libs/DB';
import { billingSubscriptionsSchema, organizationsSchema } from '@/models/Schema';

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
      .from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id))
      .limit(1);

    if (existing) {
      console.log('[save-plan] updating existing billing_subscriptions id:', existing.id);
      await db
        .update(billingSubscriptionsSchema)
        .set({ plan, isActive: true, updatedAt: new Date() })
        .where(eq(billingSubscriptionsSchema.organizationId, organization.id));
    } else {
      console.log('[save-plan] inserting new billing_subscriptions record');
      await db
        .insert(billingSubscriptionsSchema)
        .values({ organizationId: organization.id, plan, provider: 'stripe', isActive: true });
    }

    return NextResponse.json({ success: true, organizationId: organization.id, plan });
  } catch (error) {
    console.error('save-plan error:', error);
    return NextResponse.json({ error: 'Failed to save plan' }, { status: 500 });
  }
}
