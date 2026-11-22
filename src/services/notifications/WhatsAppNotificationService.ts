/**
 * WhatsApp Notification Service
 * 
 * Sends WhatsApp notifications for cancellations and refunds.
 * Supports both demo mode and Twilio integration.
 */

import { eq } from 'drizzle-orm';
import { db } from '@/libs/DB';
import { whatsappIntegrationsSchema } from '@/models/Schema';
import { getOrganizationTimezone } from '@/utils/whatsapp-formatting';
import type { UniversalBooking } from '@/types/booking';

export interface CancellationNotificationData {
  booking: UniversalBooking;
  customerName: string;
  customerPhone?: string | null;
  serviceName: string;
  cancellationType: string;
  reason?: string | null;
  refundInfo?: {
    refundType: 'free' | 'partial' | 'none';
    refundAmount?: number;
    refundPercentage?: number;
  };
}

export interface RefundNotificationData {
  booking: UniversalBooking;
  customerName: string;
  customerPhone?: string | null;
  serviceName: string;
  refundAmount: number;
  refundCurrency: string;
  refundMethod: string;
  refundStatus: 'pending' | 'processed' | 'failed';
}

/**
 * Send cancellation notification via WhatsApp
 */
export async function sendCancellationNotification(
  organizationId: number,
  data: CancellationNotificationData,
): Promise<void> {
  try {
    const integration = await getWhatsAppIntegration(organizationId);
    if (!integration || !integration.isActive) {
      console.log('[WhatsAppNotificationService] WhatsApp integration not active, skipping notification');
      return;
    }

    if (!data.customerPhone) {
      console.log('[WhatsAppNotificationService] No customer phone number, skipping notification');
      return;
    }

    const message = formatCancellationMessage(data);
    
    if (integration.integrationType === 'demo') {
      console.log('[WhatsAppNotificationService] Demo mode - would send:', message);
      // In demo mode, just log the message
      return;
    }

    if (integration.integrationType === 'twilio') {
      await sendTwilioMessage(integration.phoneNumber!, data.customerPhone, message);
      return;
    }

    console.warn('[WhatsAppNotificationService] Unknown integration type:', integration.integrationType);
  } catch (error) {
    console.error('[WhatsAppNotificationService] Failed to send cancellation notification:', error);
    // Don't throw - notification failures should not break the main flow
  }
}

/**
 * Send refund notification via WhatsApp
 */
export async function sendRefundNotification(
  organizationId: number,
  data: RefundNotificationData,
): Promise<void> {
  try {
    const integration = await getWhatsAppIntegration(organizationId);
    if (!integration || !integration.isActive) {
      console.log('[WhatsAppNotificationService] WhatsApp integration not active, skipping notification');
      return;
    }

    if (!data.customerPhone) {
      console.log('[WhatsAppNotificationService] No customer phone number, skipping notification');
      return;
    }

    const message = formatRefundMessage(data);
    
    if (integration.integrationType === 'demo') {
      console.log('[WhatsAppNotificationService] Demo mode - would send:', message);
      return;
    }

    if (integration.integrationType === 'twilio') {
      await sendTwilioMessage(integration.phoneNumber!, data.customerPhone, message);
      return;
    }

    console.warn('[WhatsAppNotificationService] Unknown integration type:', integration.integrationType);
  } catch (error) {
    console.error('[WhatsAppNotificationService] Failed to send refund notification:', error);
    // Don't throw - notification failures should not break the main flow
  }
}

/**
 * Get WhatsApp integration for organization
 */
async function getWhatsAppIntegration(organizationId: number) {
  const [integration] = await db
    .select()
    .from(whatsappIntegrationsSchema)
    .where(eq(whatsappIntegrationsSchema.organizationId, organizationId))
    .limit(1);
  
  return integration;
}

/**
 * Format cancellation message for WhatsApp
 */
function formatCancellationMessage(data: CancellationNotificationData): string {
  const timezone = 'UTC'; // Could be fetched from organization settings
  const startDate = new Date(data.booking.scheduledStart);
  const dateStr = startDate.toLocaleDateString('en-US', { 
    weekday: 'long', 
    year: 'numeric', 
    month: 'long', 
    day: 'numeric' 
  });
  const timeStr = startDate.toLocaleTimeString('en-US', { 
    hour: '2-digit', 
    minute: '2-digit' 
  });

  const lines: string[] = [
    `📋 Booking Cancellation Confirmation`,
    ``,
    `Hello ${data.customerName},`,
    ``,
    `Your booking has been cancelled:`,
    `📅 ${data.serviceName}`,
    `🕐 ${dateStr} at ${timeStr}`,
    `📝 Booking Code: ${data.booking.bookingCode || `#${data.booking.id}`}`,
  ];

  if (data.reason) {
    lines.push(`Reason: ${data.reason}`);
  }

  if (data.refundInfo) {
    lines.push(``);
    if (data.refundInfo.refundType === 'free' && data.refundInfo.refundAmount) {
      lines.push(`💰 Refund: ${data.refundInfo.refundAmount.toFixed(2)} ${data.booking.currency}`);
      lines.push(`Your refund will be processed within 5-10 business days.`);
    } else if (data.refundInfo.refundType === 'partial' && data.refundInfo.refundAmount) {
      lines.push(`💰 Partial Refund: ${data.refundInfo.refundAmount.toFixed(2)} ${data.booking.currency}`);
      lines.push(`(${data.refundInfo.refundPercentage}% of total amount)`);
      lines.push(`Your refund will be processed within 5-10 business days.`);
    } else {
      lines.push(`ℹ️ No refund is available for this cancellation.`);
    }
  }

  lines.push(``);
  lines.push(`If you have any questions, please contact us.`);

  return lines.join('\n');
}

/**
 * Format refund message for WhatsApp
 */
function formatRefundMessage(data: RefundNotificationData): string {
  const lines: string[] = [
    `💰 Refund Confirmation`,
    ``,
    `Hello ${data.customerName},`,
    ``,
    `Your refund has been ${data.refundStatus === 'processed' ? 'processed' : 'initiated'}:`,
    `📅 Booking: ${data.serviceName}`,
    `📝 Booking Code: ${data.booking.bookingCode || `#${data.booking.id}`}`,
    `💵 Amount: ${data.refundAmount.toFixed(2)} ${data.refundCurrency}`,
    `💳 Method: ${data.refundMethod}`,
  ];

  if (data.refundStatus === 'processed') {
    lines.push(``);
    lines.push(`✅ Your refund has been processed successfully.`);
    if (data.refundMethod.includes('stripe') || data.refundMethod.includes('card')) {
      lines.push(`It may take 5-10 business days to appear in your account.`);
    }
  } else if (data.refundStatus === 'pending') {
    lines.push(``);
    lines.push(`⏳ Your refund is being processed.`);
    lines.push(`You will receive another notification when it's complete.`);
  } else {
    lines.push(``);
    lines.push(`❌ There was an issue processing your refund.`);
    lines.push(`Please contact us for assistance.`);
  }

  lines.push(``);
  lines.push(`If you have any questions, please contact us.`);

  return lines.join('\n');
}

/**
 * Send message via Twilio
 * TODO: Implement actual Twilio integration
 */
async function sendTwilioMessage(
  fromNumber: string,
  toNumber: string,
  message: string,
): Promise<void> {
  // TODO: Implement Twilio API call
  // For now, just log
  console.log('[WhatsAppNotificationService] Twilio - would send:', {
    from: fromNumber,
    to: toNumber,
    message,
  });
  
  // Example implementation:
  // const twilio = require('twilio');
  // const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
  // await client.messages.create({
  //   from: `whatsapp:${fromNumber}`,
  //   to: `whatsapp:${toNumber}`,
  //   body: message,
  // });
}

