import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';

export type XenditRefundRequestPayload = {
  paymentId: string;
  referenceId?: string;
  amount: number;
  reason: string;
  idempotencyKey: string;
  metadata?: Record<string, unknown>;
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

type ResolvedPaymentDetails = {
  paymentRequestId?: string;
  channelCode?: string;
  status?: string;
};

const XENDIT_V3_API_VERSION = '2024-11-11';
const NON_GATEWAY_REFUND_CHANNEL_PATTERN =
  /(_VIRTUAL_ACCOUNT|_VA|^QRIS|^ALFAMART|^INDOMARET)$/i;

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

  private isNonGatewayRefundableChannel(channelCode?: string): boolean {
    return Boolean(
      channelCode && NON_GATEWAY_REFUND_CHANNEL_PATTERN.test(channelCode),
    );
  }

  private async resolveFromPayment(
    paymentId: string,
    authHeader: string,
  ): Promise<ResolvedPaymentDetails> {
    try {
      const res = await fetch(
        `${this.baseUrl}/v3/payments/${encodeURIComponent(paymentId)}`,
        {
          headers: {
            Authorization: `Basic ${authHeader}`,
            'api-version': XENDIT_V3_API_VERSION,
          },
        },
      );
      if (!res.ok) return {};
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!data) return {};

      return {
        paymentRequestId:
          typeof data.payment_request_id === 'string' &&
          data.payment_request_id.startsWith('pr-')
            ? data.payment_request_id
            : undefined,
        channelCode:
          typeof data.channel_code === 'string' ? data.channel_code : undefined,
        status: typeof data.status === 'string' ? data.status : undefined,
      };
    } catch {
      return {};
    }
  }

  private async resolveFromPaymentRequest(
    paymentRequestId: string,
    authHeader: string,
  ): Promise<ResolvedPaymentDetails> {
    try {
      const res = await fetch(
        `${this.baseUrl}/v3/payment_requests/${encodeURIComponent(paymentRequestId)}`,
        {
          headers: {
            Authorization: `Basic ${authHeader}`,
            'api-version': XENDIT_V3_API_VERSION,
          },
        },
      );
      if (!res.ok) return {};
      const data = (await res.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!data) return {};

      return {
        paymentRequestId,
        channelCode:
          typeof data.channel_code === 'string' ? data.channel_code : undefined,
        status: typeof data.status === 'string' ? data.status : undefined,
      };
    } catch {
      return {};
    }
  }

  private async resolveFromSession(
    sessionId: string,
    authHeader: string,
  ): Promise<ResolvedPaymentDetails> {
    try {
      const sessionRes = await fetch(
        `${this.baseUrl}/sessions/${encodeURIComponent(sessionId)}`,
        {
          headers: { Authorization: `Basic ${authHeader}` },
        },
      );
      if (!sessionRes.ok) return {};
      const sessionData = (await sessionRes.json().catch(() => null)) as Record<
        string,
        unknown
      > | null;
      if (!sessionData) return {};

      const prObj = sessionData.payment_request as
        Record<string, unknown> | undefined;
      const directPr =
        sessionData.payment_request_id ??
        sessionData.latest_payment_request_id ??
        prObj?.id;
      const nestedPaymentId =
        sessionData.payment_id ?? sessionData.latest_payment_id;

      if (
        typeof nestedPaymentId === 'string' &&
        nestedPaymentId.startsWith('py-')
      ) {
        const paymentDetails = await this.resolveFromPayment(
          nestedPaymentId,
          authHeader,
        );
        return {
          paymentRequestId:
            paymentDetails.paymentRequestId ??
            (typeof directPr === 'string' && directPr.startsWith('pr-')
              ? directPr
              : undefined),
          channelCode: paymentDetails.channelCode,
          status: paymentDetails.status,
        };
      }

      if (typeof directPr === 'string' && directPr.startsWith('pr-')) {
        return { paymentRequestId: directPr };
      }
    } catch {
      // ignore
    }
    return {};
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
    const isPayment = payload.paymentId.startsWith('py-');
    const isSession = payload.paymentId.startsWith('ps-');
    const isInvoice =
      payload.paymentId.startsWith('inv-') ||
      (!isPaymentRequest &&
        !isPayment &&
        !isSession &&
        payload.paymentId.length === 24);

    let resolvedDetails: ResolvedPaymentDetails = {};
    let paymentRequestId: string | undefined;
    let invoiceId: string | undefined;

    if (isPaymentRequest) {
      paymentRequestId = payload.paymentId;
      resolvedDetails = await this.resolveFromPaymentRequest(
        payload.paymentId,
        authHeader,
      );
    } else if (isPayment) {
      resolvedDetails = await this.resolveFromPayment(
        payload.paymentId,
        authHeader,
      );
      paymentRequestId = resolvedDetails.paymentRequestId;
    } else if (isSession) {
      resolvedDetails = await this.resolveFromSession(
        payload.paymentId,
        authHeader,
      );
      paymentRequestId = resolvedDetails.paymentRequestId;
    } else if (isInvoice) {
      invoiceId = payload.paymentId;
    } else {
      paymentRequestId = payload.paymentId;
    }

    const body: Record<string, unknown> = {
      amount: Math.round(payload.amount),
      currency: 'IDR',
      reason: xenditReason,
      reference_id: payload.referenceId || payload.idempotencyKey,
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

      const isVerifiedNonRefundableChannel =
        resolvedDetails.status === 'SUCCEEDED' &&
        this.isNonGatewayRefundableChannel(resolvedDetails.channelCode);

      // Channels like QRIS or Virtual Account do not support automated payment gateway refunds.
      // Fallback to internal balance refund so the user receives their funds in Saldo Refund.
      if (
        data?.error_code === 'REFUND_NOT_SUPPORTED' ||
        isVerifiedNonRefundableChannel
      ) {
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
          .map((item: unknown) => {
            if (item && typeof item === 'object') {
              const errObj = item as Record<string, unknown>;
              if (typeof errObj.message === 'string') return errObj.message;
              if (typeof errObj.field === 'string') return errObj.field;
            }
            return JSON.stringify(item);
          })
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
