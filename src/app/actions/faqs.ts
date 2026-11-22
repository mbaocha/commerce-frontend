'use server';

import { and, eq, or } from 'drizzle-orm';

import { defaultConfig } from '@/config/defaults';
import { db } from '@/libs/DB';
import { faqAnswersSchema, faqTemplatesSchema, knowledgeChunksSchema } from '@/models/Schema';
import { embed } from '@/utils/embeddings';
import { getOrganization } from '@/utils/organization';

// Initialize FAQ templates in database (run this once during setup)
export async function initializeFAQTemplates() {
  try {
    // Check if templates already exist
    const existingTemplates = await db
      .select()
      .from(faqTemplatesSchema)
      .limit(1);

    if (existingTemplates.length > 0) {
      return {
        success: true,
        message: 'FAQ templates already exist',
      };
    }

    // Insert default FAQ templates
    const templatesToInsert = defaultConfig.faqTemplates.map(template => ({
      question: template.question,
      scope: template.scope,
      category: template.category,
      businessCategory: template.businessCategory || null,
      displayOrder: template.displayOrder,
      isActive: true,
      placeholderHint: template.placeholderHint,
    }));

    await db.insert(faqTemplatesSchema).values(templatesToInsert);

    return {
      success: true,
      message: `Initialized ${templatesToInsert.length} FAQ templates`,
    };
  } catch (error) {
    console.error('Error initializing FAQ templates:', error);
    return {
      success: false,
      error: 'Failed to initialize FAQ templates',
    };
  }
}

// Load FAQ templates for a specific business (global + category-specific)
export async function loadFAQTemplates(businessCategory: string) {
  try {
    const templates = await db
      .select()
      .from(faqTemplatesSchema)
      .where(
        and(
          eq(faqTemplatesSchema.isActive, true),
          or(
            eq(faqTemplatesSchema.scope, 'global'),
            and(
              eq(faqTemplatesSchema.scope, 'category'),
              eq(faqTemplatesSchema.businessCategory, businessCategory),
            ),
          ),
        ),
      )
      .orderBy(faqTemplatesSchema.category, faqTemplatesSchema.displayOrder);

    return {
      success: true,
      data: templates,
    };
  } catch (error) {
    console.error('Error loading FAQ templates:', error);
    return {
      success: false,
      error: 'Failed to load FAQ templates',
      data: [],
    };
  }
}

// Load FAQ answers for an organization
export async function loadFAQAnswers() {
  try {
    // Get organization using the utility function (handles Clerk org context)
    const organization = await getOrganization();

    if (!organization) {
      return {
        success: true,
        data: [],
      };
    }

    const answers = await db
      .select()
      .from(faqAnswersSchema)
      .where(eq(faqAnswersSchema.organizationId, organization.id));

    return {
      success: true,
      data: answers,
    };
  } catch (error) {
    console.error('Error loading FAQ answers:', error);
    return {
      success: false,
      error: 'Failed to load FAQ answers',
      data: [],
    };
  }
}

// Save FAQ answers (both template-based and custom)
export async function saveFAQAnswers(answers: any[]) {
  try {
    // Get organization using the utility function (handles Clerk org context)
    const organization = await getOrganization();

    if (!organization) {
      throw new Error('Organization not found');
    }

    // Delete existing answers
    await db
      .delete(faqAnswersSchema)
      .where(eq(faqAnswersSchema.organizationId, organization.id));

    const filtered = answers.filter(a => a.answer && a.answer.trim() !== '');

    if (filtered.length === 0) {
      // Also clear any stale knowledge chunks for this org's Q&As
      await db
        .delete(knowledgeChunksSchema)
        .where(
          and(
            eq(knowledgeChunksSchema.orgId, organization.id),
            eq(knowledgeChunksSchema.sourceType, 'qa'),
          ),
        );
      return { success: true, message: 'FAQ answers saved successfully' };
    }

    // Insert Q&A rows and get back their IDs
    const inserted = await db
      .insert(faqAnswersSchema)
      .values(
        filtered.map(answer => ({
          organizationId: organization.id,
          faqTemplateId: answer.faqTemplateId || null,
          question: answer.question,
          answer: answer.answer,
          category: answer.category || null,
          displayOrder: answer.displayOrder || 0,
          isVisible: answer.isVisible !== undefined ? answer.isVisible : true,
          embedding: null,
          answerVariants: [],
        })),
      )
      .returning({ id: faqAnswersSchema.id });

    // Replace knowledge_chunks for this org's Q&As
    await db
      .delete(knowledgeChunksSchema)
      .where(
        and(
          eq(knowledgeChunksSchema.orgId, organization.id),
          eq(knowledgeChunksSchema.sourceType, 'qa'),
        ),
      );

    // Embed each question and insert chunks (non-blocking — Q&A save succeeds even if embedding fails)
    const chunks = await Promise.all(
      filtered.map(async (answer, i) => {
        const faqId = inserted[i]?.id;
        if (!faqId || !answer.question.trim()) return null;
        try {
          const embedText = `Q: ${answer.question.trim()}\nA: ${answer.answer.trim()}`;
          const embedding = await embed(embedText);
          return {
            orgId: organization.id,
            sourceType: 'qa' as const,
            sourceId: faqId,
            content: answer.answer.trim(),
            embedding,
          };
        } catch (err) {
          console.error('[saveFAQAnswers] Embedding failed for Q&A', faqId, err);
          return null;
        }
      }),
    );

    const validChunks = chunks.filter((c): c is NonNullable<typeof c> => c !== null);
    if (validChunks.length > 0) {
      await db.insert(knowledgeChunksSchema).values(validChunks);
    }

    return {
      success: true,
      message: 'FAQ answers saved successfully',
    };
  } catch (error) {
    console.error('Error saving FAQ answers:', error);
    return {
      success: false,
      error: 'Failed to save FAQ answers',
    };
  }
}

// Delete a single FAQ answer
export async function deleteFAQAnswer(answerId: number) {
  try {
    // Get organization using the utility function (handles Clerk org context)
    const organization = await getOrganization();

    if (!organization) {
      throw new Error('Organization not found');
    }

    // Delete the answer (only if it belongs to this organization)
    await db
      .delete(faqAnswersSchema)
      .where(
        and(
          eq(faqAnswersSchema.id, answerId),
          eq(faqAnswersSchema.organizationId, organization.id),
        ),
      );

    // Remove corresponding knowledge chunk
    await db
      .delete(knowledgeChunksSchema)
      .where(
        and(
          eq(knowledgeChunksSchema.orgId, organization.id),
          eq(knowledgeChunksSchema.sourceType, 'qa'),
          eq(knowledgeChunksSchema.sourceId, answerId),
        ),
      );

    return {
      success: true,
      message: 'FAQ answer deleted successfully',
    };
  } catch (error) {
    console.error('Error deleting FAQ answer:', error);
    return {
      success: false,
      error: 'Failed to delete FAQ answer',
    };
  }
}

// Get merged FAQs for display (templates + answers)
export async function getMergedFAQs(businessCategory: string) {
  try {
    // Get organization using the utility function (handles Clerk org context)
    const organization = await getOrganization();

    if (!organization) {
      return {
        success: true,
        data: {
          templateBased: [],
          custom: [],
        },
      };
    }

    // Get applicable templates
    const templates = await db
      .select()
      .from(faqTemplatesSchema)
      .where(
        and(
          eq(faqTemplatesSchema.isActive, true),
          or(
            eq(faqTemplatesSchema.scope, 'global'),
            and(
              eq(faqTemplatesSchema.scope, 'category'),
              eq(faqTemplatesSchema.businessCategory, businessCategory),
            ),
          ),
        ),
      )
      .orderBy(faqTemplatesSchema.category, faqTemplatesSchema.displayOrder);

    // Get business's answers
    const answers = await db
      .select()
      .from(faqAnswersSchema)
      .where(
        and(
          eq(faqAnswersSchema.organizationId, organization.id),
          eq(faqAnswersSchema.isVisible, true),
        ),
      );

    // Merge: templates with their answers
    // Use stored question from faq_answers (for vector search compatibility)
    const mergedFAQs = templates.map((template) => {
      const answer = answers.find(a => a.faqTemplateId === template.id);
      return {
        templateId: template.id,
        question: answer?.question || template.question, // Use stored question when available
        answer: answer?.answer || null,
        answerId: answer?.id || null,
        category: template.category,
        placeholderHint: template.placeholderHint,
        isAnswered: !!answer,
      };
    });

    // Custom FAQs (not based on templates)
    const customFAQs = answers
      .filter(a => a.faqTemplateId === null)
      .map(a => ({
        templateId: null,
        question: a.question,
        answer: a.answer,
        answerId: a.id,
        category: a.category,
        placeholderHint: null,
        isAnswered: true,
        isCustom: true,
      }));

    return {
      success: true,
      data: {
        templateBased: mergedFAQs,
        custom: customFAQs,
      },
    };
  } catch (error) {
    console.error('Error getting merged FAQs:', error);
    return {
      success: false,
      error: 'Failed to get FAQs',
      data: {
        templateBased: [],
        custom: [],
      },
    };
  }
}
