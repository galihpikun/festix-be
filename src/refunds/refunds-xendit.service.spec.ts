import { BadGatewayException, ForbiddenException } from '@nestjs/common';
import { RefundsXenditService } from './refunds-xendit.service';

describe('RefundsXenditService', () => {
  let service: RefundsXenditService;
  const originalEnv = process.env;

  beforeEach(() => {
    service = new RefundsXenditService();
    process.env = {
      ...originalEnv,
      XENDIT_SECRET_KEY: 'test-secret-key',
      XENDIT_WEBHOOK_TOKEN: 'test-webhook-token',
    };
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  describe('verifyWebhookToken', () => {
    it('should pass for matching token', () => {
      expect(() =>
        service.verifyWebhookToken('test-webhook-token'),
      ).not.toThrow();
    });

    it('should throw ForbiddenException for invalid token', () => {
      expect(() => service.verifyWebhookToken('wrong-token')).toThrow(
        ForbiddenException,
      );
    });
  });

  describe('createRefund', () => {
    it('should call Xendit API with Basic auth and Idempotency-key', async () => {
      const mockResponse = {
        id: 'rfd-12345',
        payment_id: 'py-123',
        amount: 95000,
        status: 'PENDING',
        reason: 'REQUESTED_BY_CUSTOMER',
        created: '2026-11-10T00:00:00Z',
        updated: '2026-11-10T00:00:00Z',
      };

      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: jest.fn().mockResolvedValue(mockResponse),
      } as any);

      const result = await service.createRefund({
        paymentId: 'py-123',
        amount: 95000,
        reason: 'REQUESTED_BY_CUSTOMER',
        idempotencyKey: 'idemp-1',
      });

      expect(result.id).toBe('rfd-12345');
      expect(global.fetch).toHaveBeenCalledWith(
        'https://api.xendit.co/refunds',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'Idempotency-key': 'idemp-1',
          }),
        }),
      );
    });

    it('should throw BadGatewayException if Xendit returns error', async () => {
      global.fetch = jest.fn().mockResolvedValue({
        ok: false,
        status: 400,
        json: jest.fn().mockResolvedValue({ message: 'Payment not found' }),
      } as any);

      await expect(
        service.createRefund({
          paymentId: 'py-invalid',
          amount: 50000,
          reason: 'OTHER',
          idempotencyKey: 'idemp-2',
        }),
      ).rejects.toThrow(BadGatewayException);
    });

    it('should resolve py- payment_id to pr- payment_request_id before calling /refunds', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            payment_id: 'py-abc',
            payment_request_id: 'pr-resolved-1',
          }),
        } as any)
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            id: 'rfd-999',
            payment_id: 'py-abc',
            amount: 95000,
            status: 'SUCCEEDED',
            reason: 'REQUESTED_BY_CUSTOMER',
            created: '2026-12-08T00:00:00Z',
            updated: '2026-12-08T00:00:00Z',
          }),
        } as any);

      const res = await service.createRefund({
        paymentId: 'py-abc',
        amount: 95000,
        reason: 'REQUESTED_BY_CUSTOMER',
        idempotencyKey: 'idemp-3',
      });

      expect(res.id).toBe('rfd-999');
      expect(global.fetch).toHaveBeenNthCalledWith(
        1,
        'https://api.xendit.co/v3/payments/py-abc',
        expect.objectContaining({
          headers: expect.objectContaining({
            'api-version': '2024-11-11',
          }),
        }),
      );
      expect(global.fetch).toHaveBeenNthCalledWith(
        2,
        'https://api.xendit.co/refunds',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('"payment_request_id":"pr-resolved-1"'),
        }),
      );
    });

    it('should fallback to internal balance SUCCEEDED when verified VA/QRIS payment is rejected by /refunds', async () => {
      global.fetch = jest
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: jest.fn().mockResolvedValue({
            payment_id: 'py-va-1',
            payment_request_id: 'pr-va-1',
            channel_code: 'BCA_VIRTUAL_ACCOUNT',
            status: 'SUCCEEDED',
          }),
        } as any)
        .mockResolvedValueOnce({
          ok: false,
          status: 400,
          json: jest.fn().mockResolvedValue({
            error_code: 'DATA_NOT_FOUND',
            message:
              'We couldn’t find a valid payment matching the payment request or invoice id given.',
          }),
        } as any);

      const res = await service.createRefund({
        paymentId: 'py-va-1',
        referenceId: 'ORD-VA-1',
        amount: 1900000,
        reason: 'REQUESTED_BY_CUSTOMER',
        idempotencyKey: 'idemp-va-1',
      });

      expect(res.status).toBe('SUCCEEDED');
      expect(res.id).toMatch(/^manual_balance_/);
      expect(res.reason).toBe(
        'CHANNEL_REFUND_NOT_SUPPORTED_FALLBACK_TO_INTERNAL_BALANCE',
      );
    });
  });
});
