import { Controller, Get, NotFoundException, Query, Redirect } from '@nestjs/common';
import { AppService } from './app.service';

@Controller()
export class AppController {
  constructor(private readonly appService: AppService) {}

  getHello(): string {
    return this.appService.getHello();
  }

  @Get()
  @Redirect()
  redirectPasswordRecoveryError(
    @Query() query: Record<string, string | undefined>,
  ): { url: string; statusCode: number } {
    if (!query.error && !query.error_code) throw new NotFoundException();

    const webAppUrl = process.env.WEB_APP_URL ?? 'https://medilink-nu-ten.vercel.app';
    const target = new URL('/reset-password', webAppUrl);
    for (const key of ['error', 'error_code', 'error_description', 'error_uri']) {
      const value = query[key];
      if (typeof value === 'string') target.searchParams.set(key, value);
    }
    return { url: target.toString(), statusCode: 302 };
  }

  // V2 route copies

  @Get('v2')
  getHelloV2(): string {
    return this.appService.getHelloV2();
  }
}
