import { Module } from '@nestjs/common';
import { RedisModule } from '../../redis';
import { ClientToolBridge } from './client-tool-bridge.service';
import { BrowserExtensionService } from './browser-extension.service';

/**
 * Tools that run on a client: the desktop's built-in browser (over the chat
 * stream) and Flow in Chrome (over the extension's socket). Shared by chat,
 * which makes the calls, and the WebSocket gateway, which takes the
 * extension's results.
 */
@Module({
  imports: [RedisModule],
  providers: [ClientToolBridge, BrowserExtensionService],
  exports: [ClientToolBridge, BrowserExtensionService],
})
export class ClientToolsModule {}
