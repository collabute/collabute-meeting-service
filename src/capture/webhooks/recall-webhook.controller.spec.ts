import { BadRequestException } from '@nestjs/common';
import { RecallWebhookController } from './recall-webhook.controller';

describe('RecallWebhookController', () => {
  it('requires the route-scoped raw body and delegates accepted bytes', async () => {
    const service = { ingest: jest.fn().mockResolvedValue({ status: 'duplicate' }) };
    const controller = new RecallWebhookController(service as never);
    const body = Buffer.from('{}');
    await expect(controller.receive(body, { 'webhook-id': 'msg_1' })).resolves.toEqual({
      status: 'duplicate',
    });
    expect(service.ingest).toHaveBeenCalledWith(body, { 'webhook-id': 'msg_1' });
    await expect(controller.receive({}, {})).rejects.toBeInstanceOf(BadRequestException);
  });
});
