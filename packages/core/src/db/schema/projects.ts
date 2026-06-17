import { sql } from 'drizzle-orm';
import { index, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    firebaseAud: text('firebase_aud').unique(),
    status: text('status', { enum: ['active', 'disabled'] })
      .notNull()
      .default('active'),
    falApiKey: text('fal_api_key'),
    // Per-project fal **Admin** key for billing-sync (exact-cost pull).
    // NULL → fall back to env FAL_ADMIN_API_KEY. Pairs with fal_api_key:
    // both must belong to the SAME fal account, since billing-events are
    // account-scoped (TODO #40 / billing-sync).
    falAdminKey: text('fal_admin_key'),
    rateLimitRpm: integer('rate_limit_rpm'),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_projects_firebase_aud')
      .on(table.firebaseAud)
      .where(sql`${table.firebaseAud} IS NOT NULL`),
  ],
);

export type Project = typeof projects.$inferSelect;
export type NewProject = typeof projects.$inferInsert;
