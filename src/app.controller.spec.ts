import { NotFoundException } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';

describe('AppController password recovery fallback', () => {
  const previousWebAppUrl = process.env.WEB_APP_URL;
  const controller = new AppController(new AppService());

  afterAll(() => {
    if (previousWebAppUrl === undefined) delete process.env.WEB_APP_URL;
    else process.env.WEB_APP_URL = previousWebAppUrl;
  });

  it('redirects Supabase recovery errors to the Web reset page', () => {
    process.env.WEB_APP_URL = 'https://medilink.example';
    const result = controller.redirectPasswordRecoveryError({
      error: 'access_denied',
      error_code: 'otp_expired',
      error_description: 'Email link is invalid or has expired',
      unrelated: 'ignored',
    });

    expect(result.statusCode).toBe(302);
    expect(result.url).toBe(
      'https://medilink.example/reset-password?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired',
    );
  });

  it('keeps unrelated requests to the API root as not found', () => {
    expect(() => controller.redirectPasswordRecoveryError({})).toThrow(
      NotFoundException,
    );
  });
});
