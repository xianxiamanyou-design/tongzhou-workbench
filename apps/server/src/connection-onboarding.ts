import type { FastifyRequest } from 'fastify';
import {
  deviceConnectRequestSchema, deviceConnectTicketSchema,
  type ConnectAgent, type ConnectionOnboardingView, type DeviceConnectTicket,
} from '../../../packages/contracts/src/connection-onboarding.js';
import type { Devices } from './devices.js';
import type { Engine } from './engine.js';
import type { ServiceProfile } from './service-profile.js';

const macDeviceAgents: ConnectAgent[] = ['codex', 'hermes', 'qoder-cn', 'zcode'];

/** Browser setup metadata only. A ticket does not grant device execution. */
export class ConnectionOnboarding {
  constructor(private engine: Engine, private devices: Devices, private profile: ServiceProfile) {}
  private origin(request: FastifyRequest) {
    // The scoped hooks have already verified Host and Origin. Still select a
    // configured origin, never create a URL from an arbitrary request header.
    const configured = this.profile.publicOrigin ?? [...this.profile.origins].find(origin => {
      try { return new URL(origin).host === request.headers.host; } catch { return false; }
    });
    if (!configured || !this.profile.origins.has(configured))
      throw Object.assign(Error('未配置可用的协作服务来源'), { statusCode: 403 });
    return configured;
  }
  view(request: FastifyRequest): ConnectionOnboardingView {
    const platform = this.engine.hostPlatform;
    return {
      platform: platform === 'darwin' || platform === 'win32' || platform === 'linux' ? platform : 'other',
      arch: this.engine.hostArch,
      serviceMode: this.profile.mode,
      serviceOrigin: this.origin(request),
      nativeHostAvailable: this.profile.mode === 'local' && platform === 'darwin',
      // A friends service may coordinate a different OS on the paired device.
      supportedDeviceAgents: this.profile.mode === 'friends' || platform === 'darwin'
        ? [...macDeviceAgents] : platform === 'win32' ? ['codex'] : [],
      modelApiAvailable: this.profile.mode === 'local',
      ...(this.profile.mode === 'local' && (platform === 'darwin' || platform === 'win32') &&
        process.env.RELAY_PREPARED_DEVICE_CONNECT === '1' ? {preparedDeviceConnectAvailable: true} : {}),
    };
  }
  ticket(actor: string, raw: unknown, request: FastifyRequest): DeviceConnectTicket {
    const intent = deviceConnectRequestSchema.parse(raw), view = this.view(request);
    if (!view.supportedDeviceAgents.includes(intent.agent))
      throw Object.assign(Error('当前设备尚无此 Agent 的已实现连接流程'), { statusCode: 400 });
    const pairing = this.devices.begin(actor, intent);
    return deviceConnectTicketSchema.parse({ version: 1, serviceOrigin: view.serviceOrigin, ...pairing, ...intent });
  }
}
