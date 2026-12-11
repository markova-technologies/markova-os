import { Injectable } from '@nestjs/common';
import { createClient, RedisClientType } from 'redis';

/**
 * Plan-aware rate limiter using Redis.
 * Limits are per-tenant per minute.
 */
@Injectable()
export class RateLimiterService {
  private redisClient: RedisClientType;
  private localFallbackBuckets = new Map<string, { count: number; resetAt: number }>();

  // Per-plan request limits (requests per minute)
  private readonly PLAN_LIMITS: Record<string, number> = {
    // Canonical plan IDs (from tenant-service pricing)
    starter: 60,
    basic: 60,
    growth: 200,
    plus: 200,
    enterprise: 1000,
    // Legacy aliases
    free: 30,
    trial: 30,
  };

  constructor() {
    const redisUrl = process.env.REDIS_URL || `redis://${process.env.REDIS_HOST || 'redis'}:${process.env.REDIS_PORT || 6379}`;
    this.redisClient = createClient({
      url: redisUrl,
    }) as RedisClientType;
    this.redisClient.on('error', (err) =>
      console.error('Redis RateLimiter Error', err),
    );
    this.redisClient
      .connect()
      .catch((err) =>
        console.error('Failed to connect to Redis for RateLimiter:', err),
      );
  }

  private checkInMemoryFallback(tenantId: string, limit: number): boolean {
    const now = Date.now();
    const bucket = this.localFallbackBuckets.get(tenantId);
    if (!bucket || now >= bucket.resetAt) {
      if (this.localFallbackBuckets.size > 10000) {
        this.localFallbackBuckets.clear();
      }
      this.localFallbackBuckets.set(tenantId, { count: 1, resetAt: now + 60_000 });
      return 1 > limit;
    }
    bucket.count += 1;
    return bucket.count > limit;
  }

  /**
   * Returns true if the tenant has exceeded their plan's rate limit.
   * Uses a fail-closed per-process in-memory token bucket if Redis/Valkey is unavailable (INSA-GAP-05).
   */
  async isRateLimited(tenantId: string, plan = 'starter'): Promise<boolean> {
    const limit = this.PLAN_LIMITS[plan] ?? this.PLAN_LIMITS.starter;
    if (!this.redisClient.isReady) {
      return this.checkInMemoryFallback(tenantId, limit);
    }
    try {
      const rateLimitKey = `rate_limit:${tenantId}`;
      const multi = this.redisClient.multi();
      multi.incr(rateLimitKey);
      multi.expire(rateLimitKey, 60, 'NX');
      const results = await multi.exec();

      const requests = (results?.[0] as unknown as number) ?? 1;
      return requests > limit;
    } catch (err: any) {
      console.error('Rate limit checking failed, falling back to in-memory limiter:', err?.message || err);
      return this.checkInMemoryFallback(tenantId, limit);
    }
  }
}
