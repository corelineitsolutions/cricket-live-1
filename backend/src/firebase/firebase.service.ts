import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { App, cert, deleteApp, getApps, initializeApp } from 'firebase-admin/app';
import { getMessaging, Messaging } from 'firebase-admin/messaging';
import { AppConfigService } from '../config/app-config.service';

const FIREBASE_APP_NAME = 'cricket-live';

@Injectable()
export class FirebaseService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FirebaseService.name);
  private app: App | null = null;

  constructor(private readonly config: AppConfigService) {}

  onModuleInit(): void {
    const projectId = this.config.firebaseProjectId.trim();
    const clientEmail = this.config.firebaseClientEmail.trim();
    const privateKey = this.config.firebasePrivateKey.trim();

    if (!projectId || !clientEmail || !privateKey) {
      this.logger.warn('Firebase Admin is not configured. Push delivery is disabled.');
      return;
    }

    try {
      const normalizedKey = privateKey
        .replace(/^"|"$/g, '')
        .replace(/\\n/g, '\n')
        .trim();
      if (!/BEGIN [A-Z ]*PRIVATE KEY/.test(normalizedKey) || !/END [A-Z ]*PRIVATE KEY/.test(normalizedKey)) {
        this.logger.error(
          'Firebase Admin failed: FIREBASE_PRIVATE_KEY must be a full PEM (-----BEGIN PRIVATE KEY----- … -----END PRIVATE KEY-----) in one quoted .env line with \\n newlines.',
        );
        return;
      }
      this.app =
        getApps().find((app) => app.name === FIREBASE_APP_NAME) ??
        initializeApp(
          {
            credential: cert({
              projectId,
              clientEmail,
              privateKey: normalizedKey,
            }),
          },
          FIREBASE_APP_NAME,
        );
      this.logger.log('Firebase Admin initialized');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      this.logger.error(`Firebase Admin failed to initialize (${message}). Push delivery is disabled.`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.app) {
      await deleteApp(this.app);
      this.app = null;
    }
  }

  isReady(): boolean {
    return this.app !== null;
  }

  getApp(): App | null {
    return this.app;
  }

  /** Project metadata from the Admin SDK (null fields when not connected). */
  projectInfo(): { projectId: string | null; clientEmail: string | null; appName: string | null } {
    if (!this.app) {
      return { projectId: null, clientEmail: null, appName: null };
    }
    const projectId =
      (typeof this.app.options.projectId === 'string' && this.app.options.projectId) ||
      this.config.firebaseProjectId.trim() ||
      null;
    return {
      projectId,
      clientEmail: this.config.firebaseClientEmail.trim() || null,
      appName: this.app.name,
    };
  }

  /** Null when Firebase is not configured; callers skip delivery. */
  getMessaging(): Messaging | null {
    return this.app ? getMessaging(this.app) : null;
  }
}
