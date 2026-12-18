import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { jwtSecret, sessionTtlHours } from './auth.constants';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { StepUpService } from './step-up.service';
import { TwoFactorService } from './two-factor.service';

// Global: StepUpService guards changes that reach every branch, in several modules (SEC6).
@Global()
@Module({
  imports: [
    JwtModule.registerAsync({
      useFactory: () => ({
        secret: jwtSecret(),
        signOptions: { expiresIn: `${sessionTtlHours()}h`, issuer: 'kdcc-darpan' },
        verifyOptions: { issuer: 'kdcc-darpan' },
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, TwoFactorService, StepUpService, { provide: APP_GUARD, useClass: AuthGuard }],
  // JwtModule: the dashboard's live channel checks the same session cookie.
  exports: [TwoFactorService, StepUpService, JwtModule],
})
export class AuthModule {}
