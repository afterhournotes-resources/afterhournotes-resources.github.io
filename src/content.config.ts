import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const guides = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/guides' }),
  schema: z.object({
    title: z.string(),
    subtitle: z.string(),
    pillar: z.enum(['internships', 'ai-product', 'silicon', 'ydig', 'typekaro', 'mockaro', 'derive', 'audit', 'patterns', 'upsolve', 'dryrun', 'exams', 'hackathons', 'oa-traps', 'interviews', 'prompting', 'core-cs', 'systems']),
    pillarLabel: z.string(),
    status: z.enum(['live', 'starter', 'vault']).default('live'),
    readingTime: z.string(),
    reelHook: z.string().optional(),
    tags: z.array(z.string()).default([]),
    featured: z.boolean().default(false),
    order: z.number().default(99),
    pdfPath: z.string().optional(),
    updatedAt: z.string(),
  }),
});

export const collections = { guides };
