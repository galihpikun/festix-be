import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

export type XenditRefundRequestPayload = {
  paymentId: string;
  amount: number;
  reason: string;
  idempotencyKey: string;
  metadata?: Record<string, any>;
};

export type XenditRefundResponse = {
  id: string;
  payment_id: string;
  amount: number;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  reason: string;
  created: string;
  updated: string;
};

@Injectable()
export class RefundsXenditService {
  private readonly baseUrl = 'https://api.xendit.co';

  private getSecretKey(): string {
    const key = process.env.XENDIT_SECRET_KEY;
    if (!key) {
      throw new BadRequestException('XENDIT_SECRET_KEY is not configured');
    }
    return key;
  }

  getWebhookToken(): string {
    const token = process.env.XENDIT_WEBHOOK_TOKEN;
    if (!token) {
      throw new BadRequestException('XENDIT_WEBHOOK_TOKEN is not configured');
    }
    return token;
  }

  verifyWebhookToken(receivedToken: string): void {
    const expected = this.getWebhookToken();
    if (receivedToken !== expected) {
      throw new ForbiddenException('Invalid webhook verification token');
    }
  }

  async createRefund(
    payload: XenditRefundRequestPayload,
  ): Promise<XenditRefundResponse> {
    const secretKey = this.getSecretKey();
    const authHeader = Buffer.from(`${secretKey}:`).toString('base64');

    const validReasons = [
      'REQUESTED_BY_CUSTOMER',
      'DUPLICATE',
      'FRAUDULENT',
      'CANCELLATION',
      'OTHERS',
    ];
    const xenditReason = validReasons.includes(payload.reason)
      ? payload.reason
      : 'REQUESTED_BY_CUSTOMER';

    const isPaymentRequest = payload.paymentId.startsWith('pr-');
    const isSession = payload.paymentId.startsWith('ps-');
    const isInvoice =
      payload.paymentId.startsWith('inv-') ||
      (!isPaymentRequest && !isSession && payload.paymentId.length === 24);

    let paymentRequestId: string | undefined;
    let invoiceId: string | undefined;

    if (isPaymentRequest) {
      paymentRequestId = payload.paymentId;
    } else if (isSession) {
      try {
        const sessionRes = await fetch(
          `${this.baseUrl}/sessions/${payload.paymentId}`,
          {
            headers: { Authorization: `Basic ${authHeader}` },
          },
        );
        if (sessionRes.ok) {
          const sessionData = await sessionRes.json();
          paymentRequestId =
            sessionData.payment_request_id ||
            sessionData.latest_payment_request_id;
        }
      } catch {
        // ignore
      }
      if (!paymentRequestId) {
        paymentRequestId = payload.paymentId;
      }
    } else if (isInvoice) {
      invoiceId = payload.paymentId;
    } else {
      paymentRequestId = payload.paymentId;
    }

    const body: Record<string, any> = {
      amount: Math.round(payload.amount),
      reason: xenditReason,
    };

    if (paymentRequestId) {
      body.payment_request_id = paymentRequestId;
    } else if (invoiceId) {
      body.invoice_id = invoiceId;
    } else {
      body.payment_id = payload.paymentId;
    }

    if (payload.metadata || payload.reason) {
      body.metadata = {
        ...payload.metadata,
        customerReason: payload.reason,
      };
    }

    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/refunds`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Basic ${authHeader}`,
          'Idempotency-key': payload.idempotencyKey,
        },
        body: JSON.stringify(body),
      });
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Network error';
      throw new BadGatewayException(
        `Failed to reach Xendit refund gateway: ${msg}`,
      );
    }

    const data = (await response.json().catch(() => null)) as Record<
      string,
      unknown
    > | null;

    if (!response.ok) {
      console.error('Xendit refund error response:', data);

      // Channels like QRIS or Virtual Account do not support automated payment gateway refunds.
      // Fallback to internal balance refund so the user receives their funds in Saldo Refund.
      if (data?.error_code === 'REFUND_NOT_SUPPORTED') {
        return {
          id: `manual_balance_${Date.now()}`,
          payment_id: payload.paymentId,
          amount: payload.amount,
          status: 'SUCCEEDED',
          reason: 'CHANNEL_REFUND_NOT_SUPPORTED_FALLBACK_TO_INTERNAL_BALANCE',
          created: new Date().toISOString(),
          updated: new Date().toISOString(),
        };
      }

      let detailedMsg = '';
      if (Array.isArray(data?.errors)) {
        detailedMsg = data.errors
          .map((e: any) => e.message || e.field || JSON.stringify(e))
          .join('; ');
      }
      const errorMsg =
        detailedMsg ||
        (typeof data?.message === 'string' && data.message) ||
        (typeof data?.error_code === 'string' && data.error_code) ||
        `Xendit refund request rejected with status ${response.status}`;
      throw new BadGatewayException(errorMsg);
    }

    if (!data?.id || typeof data.id !== 'string') {
      throw new BadGatewayException('Xendit refund response missing refund ID');
    }

    return data as unknown as XenditRefundResponse;
  }
}
