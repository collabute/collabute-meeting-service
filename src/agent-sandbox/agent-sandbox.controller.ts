import { BadRequestException, Controller, Delete, Get, Post } from '@nestjs/common';
import { CurrentUser, type RequestUser } from '../common';
import { AgentSandboxService, type CloudBrowserStatus } from './agent-sandbox.service';

/**
 * The signed-in user's cloud browser (/api/agent-sandbox, proxied from the
 * gateway): Connect sites, its status, and Forget. Connect and finish answer
 * at once; the desktop polls GET until the state settles.
 */
@Controller('agent-sandbox')
export class AgentSandboxController {
  constructor(private readonly sandbox: AgentSandboxService) {}

  @Get()
  status(@CurrentUser() user: RequestUser): Promise<CloudBrowserStatus> {
    return this.sandbox.getStatus(user.id);
  }

  @Post('connect')
  connect(@CurrentUser() user: RequestUser): Promise<CloudBrowserStatus> {
    if (!user.organizationId) {
      throw new BadRequestException('User must be part of an organization');
    }
    return this.sandbox.startConnect({ id: user.id, organizationId: user.organizationId });
  }

  @Post('connect/finish')
  finish(@CurrentUser() user: RequestUser): Promise<CloudBrowserStatus> {
    return this.sandbox.finishConnect(user.id);
  }

  @Post('connect/cancel')
  cancel(@CurrentUser() user: RequestUser): Promise<CloudBrowserStatus> {
    return this.sandbox.cancelConnect(user.id);
  }

  @Delete()
  forget(@CurrentUser() user: RequestUser): Promise<CloudBrowserStatus> {
    return this.sandbox.forget(user.id);
  }
}
