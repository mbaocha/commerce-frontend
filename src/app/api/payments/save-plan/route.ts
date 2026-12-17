import { auth } from '@clerk/nextjs/server';
import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';

import { db } from '@/libs/DB';
import { billingSubscriptionsSchema } from '@/models/Schema';
import { getOrganization } from '@/utils/organization';

export async function POST(req: Request) {
  try {
    const { userId } = await auth();

    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized (no userId)' }, { status: 401 });
    }

    const body = await req.json().catch(() => ({}));
    const plan = body?.plan as string | undefined;

    if (!plan) {
      return NextResponse.json({ error: 'Plan is required' }, { status: 400 });
    }

    const organization = await getOrganization();
    if (!organization || organization.userId !== userId) {
      console.warn('[save-plan] No organization for userId');
      return NextResponse.json({ error: 'Organization not found for user' }, { status: 404 });
    }

    const [existing] = await db
      .select()
      .from(billingSubscriptionsSchema)
      .where(eq(billingSubscriptionsSchema.organizationId, organization.id))
      .limit(1);

    if (existing) {
      await db
        .update(billingSubscriptionsSchema)
        .set({ plan, isActive: true, updatedAt: new Date() })
        .where(eq(billingSubscriptionsSchema.organizationId, organization.id));
    } else {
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
