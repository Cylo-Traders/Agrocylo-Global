export interface IndexContractEventsJobData {
  eventType: string;
  eventData: unknown;
  ledger: string;
  eventIndex: number;
  timestamp: string;
}

export interface IndexProductDataJobData {
  productId: string;
  action: 'create' | 'update' | 'delete';
  data?: Record<string, unknown>;
}

export interface AggregateMetricsJobData {
  metricName: string;
  granularity: 'hourly' | 'daily' | 'weekly';
  startDate: string;
  endDate: string;
}

export interface GenerateReportJobData {
  reportType: 'sales' | 'inventory' | 'demand' | 'supply';
  parameters: Record<string, unknown>;
}

export type AggregatePriceIndexJobData = Record<string, never>;

export interface SendEmailJobData {
  to: string;
  subject: string;
  body: string;
  html?: string;
}

export interface SendPushJobData {
  walletAddress: string;
  title: string;
  body: string;
  data?: Record<string, unknown>;
}

export interface SendWebSocketJobData {
  event: string;
  data: unknown;
  wallets?: string[];
}

export interface PersistNotificationJobData {
  walletAddress: string;
  type: string;
  orderId?: string;
  amount?: string;
  token?: string;
  milestone?: number;
  winner?: string;
  condition?: string;
  severity?: string;
  sourceEventId?: string;
}

export interface RetryEscrowNotificationJobData {
  action: string;
  orderId: string;
  amount?: string;
  token?: string;
  farmerAddress?: string;
  buyerAddress?: string;
  sourceEventId?: string;
}
