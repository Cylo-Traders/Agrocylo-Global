import type { Job } from 'bullmq';
import logger from '../../config/logger.js';
import { NotificationEventType } from '../../enums/notificationEventType.js';
import type {
  PersistNotificationJobData,
  RetryEscrowNotificationJobData,
  SendEmailJobData,
  SendPushJobData,
  SendWebSocketJobData,
} from '../job-types.js';
import { publishWsEvent } from '../../services/wsEventBus.js';
import { NotificationService } from '../../services/notificationService.js';

async function handleSendEmail(job: Job<SendEmailJobData>): Promise<void> {
  const { to, subject, html } = job.data;

  if (!to || !subject) {
    logger.warn('Email job missing required fields', {
      jobId: job.id,
      hasTo: !!to,
      hasSubject: !!subject,
    });
    return;
  }

  try {
    logger.info('Email would be sent', {
      jobId: job.id,
      to,
      subject,
      hasHtml: !!html,
    });

    // Placeholder for actual email provider integration (e.g., SendGrid, SES, SMTP)
    // await emailService.send({ to, subject, body, html });
  } catch (error) {
    logger.error('Failed to send email', error, {
      jobId: job.id,
      to,
      subject,
    });
    throw error;
  }
}

async function handleSendPush(job: Job<SendPushJobData>): Promise<void> {
  const { walletAddress, title, body, data } = job.data;

  if (!walletAddress || !title) {
    logger.warn('Push notification job missing required fields', {
      jobId: job.id,
      hasWallet: !!walletAddress,
      hasTitle: !!title,
    });
    return;
  }

  try {
    await NotificationService.notify({
      walletAddress,
      type: 'ORDER_CREATED' as never,
      orderId: (data?.orderId as string | undefined) ?? 'unknown',
    });

    await publishWsEvent({
      event: 'notification:push',
      data: {
        title,
        body,
        data: data ?? null,
        timestamp: new Date().toISOString(),
      },
      wallets: [walletAddress],
    });

    logger.info('Push notification published for API WebSocket delivery', {
      jobId: job.id,
      walletAddress,
    });
  } catch (error) {
    logger.error('Failed to send push notification', error, {
      jobId: job.id,
      walletAddress,
    });
    throw error;
  }
}

async function handleSendWebSocket(job: Job<SendWebSocketJobData>): Promise<void> {
  const { event, data, wallets } = job.data;

  if (!event) {
    logger.warn('WebSocket job missing required event field', {
      jobId: job.id,
    });
    return;
  }

  try {
    if (wallets && wallets.length > 0) {
      await publishWsEvent({ event, data, wallets });
      logger.info('WebSocket message sent to specific wallets', {
        jobId: job.id,
        event,
        walletCount: wallets.length,
      });
    } else {
      await publishWsEvent({ event, data });
      logger.info('WebSocket message broadcast to all clients', {
        jobId: job.id,
        event,
      });
    }
  } catch (error) {
    logger.error('Failed to send WebSocket message', error, {
      jobId: job.id,
      event,
    });
    throw error;
  }
}

async function handlePersistNotification(job: Job<PersistNotificationJobData>): Promise<void> {
  const { walletAddress, type, orderId, amount, token, condition, severity, sourceEventId } =
    job.data;
  if (!walletAddress || !type) {
    logger.warn('Persist notification job missing required fields', {
      jobId: job.id,
      hasWallet: !!walletAddress,
      hasType: !!type,
    });
    return;
  }

  await NotificationService.notify({
    walletAddress,
    type: type as NotificationEventType,
    orderId,
    amount,
    token,
    condition,
    severity,
    sourceEventId,
  });
}

async function handleRetryEscrowNotification(
  job: Job<RetryEscrowNotificationJobData>
): Promise<void> {
  const { action, orderId } = job.data;
  if (!action || !orderId) {
    logger.warn('Retry escrow notification job missing required fields', {
      jobId: job.id,
      hasAction: !!action,
      hasOrderId: !!orderId,
    });
    return;
  }

  await NotificationService.notifyFromEscrowEvent(job.data);
}

export async function processNotifications(job: Job): Promise<void> {
  try {
    logger.info('Notification job started', {
      jobId: job.id,
      name: job.name,
      attempt: job.attemptsMade,
    });

    switch (job.name) {
      case 'send-email':
        await handleSendEmail(job);
        break;
      case 'send-push':
        await handleSendPush(job);
        break;
      case 'send-websocket':
        await handleSendWebSocket(job);
        break;
      case 'persist-notification':
        await handlePersistNotification(job);
        break;
      case 'retry-escrow-notification':
        await handleRetryEscrowNotification(job);
        break;
      default:
        // Fail loudly so unsupported jobs are not silently marked complete.
        throw new Error(`Unknown notification job name: ${job.name}`);
    }
  } catch (error) {
    const maxAttempts = job.opts?.attempts ?? 1;
    const attemptNumber = (job.attemptsMade ?? 0) + 1;
    logger.error('Notification job failed', error, {
      jobId: job.id,
      name: job.name,
      attempt: job.attemptsMade,
      maxAttempts,
      permanentFailure: maxAttempts > 1 && attemptNumber >= maxAttempts,
    });
    throw error;
  }
}
