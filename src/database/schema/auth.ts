import { type InferSelectModel } from 'drizzle-orm';
import { pgTable, text, timestamp, boolean, index, unique, uniqueIndex } from 'drizzle-orm/pg-core';

// User table - owned by API Gateway, read-only for Meeting Service
export const user = pgTable('user', {
  id: text('id').primaryKey(),
  name: text('name'),
  email: text('email').notNull().unique(),
  jobTitle: text('job_title'),
  emailVerified: boolean('email_verified').default(false).notNull(),
  image: text('image'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at')
    .defaultNow()
    .$onUpdate(() => new Date())
    .notNull(),
});

// Organization table - owned by API Gateway, read-only for Meeting Service
export const organization = pgTable(
  'organization',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    logo: text('logo'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    metadata: text('metadata'),
    primaryDomain: text('primary_domain'),
  },
  (table) => [uniqueIndex('organization_slug_uidx').on(table.slug)],
);

// Member table - owned by API Gateway, read-only for Meeting Service
export const member = pgTable(
  'member',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull(),
    userId: text('user_id').notNull(),
    role: text('role').default('member').notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    tenantIdentityUnique: unique('member_id_org_user_unique').on(
      table.id,
      table.organizationId,
      table.userId,
    ),
    organizationIdIdx: index('member_organizationId_idx').on(table.organizationId),
    userIdIdx: index('member_userId_idx').on(table.userId),
  }),
);

// Aliases for consistency
export { user as users };
export { organization as organizations };
export { member as members };

// Types
export type User = InferSelectModel<typeof user>;
export type Organization = InferSelectModel<typeof organization>;
export type Member = InferSelectModel<typeof member>;
