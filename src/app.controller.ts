import { Controller, Get } from '@nestjs/common';
import { Public } from './common';

@Controller()
export class AppController {
  @Get('health')
  @Public()
  health() {
    return { status: 'ok', service: 'meeting-service' };
  }

  @Get('healthz')
  @Public()
  healthz() {
    return { status: 'ok', service: 'meeting-service' };
  }
}
