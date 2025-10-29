'use server';

import { auth } from '@clerk/nextjs/server';
import { and, eq, or, isNull } from 'drizzle-orm';

import { db } from '@/libs/DB';
import { organizationsSchema, faqTemplatesSchema, faqAnswersSchema } from '@/models/Schema';
import { defaultConfig } from '@/config/defaults';

// Initialize FAQ templates in database (run this once during setup)
export async function initializeFAQTemplates() {
  console.log('initializeFAQTemplates server action called');
  try {
    // Check if templates already exist
    const existingTemplates = await db
      .select()
      .from(faqTemplatesSchema)
      .limit(1);

    if (existingTemplates.length > 0) {
      console.log('FAQ templates already initialized');
      return {
        success: true,
        message: 'FAQ templates already exist'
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
    console.log(`Initialized ${templatesToInsert.length} FAQ templates`);

    return {
      success: true,
      message: `Initialized ${templatesToInsert.length} FAQ templates`
    };
  } catch (error) {
    console.error('Error initializing FAQ templates:', error);
    return {
      success: false,
      error: 'Failed to initialize FAQ templates'
    };
  }
}

// Load FAQ templates for a specific business (global + category-specific)
export async function loadFAQTemplates(businessCategory: string) {
  console.log('loadFAQTemplates server action called', { businessCategory });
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
              eq(faqTemplatesSchema.businessCategory, businessCategory)
            )
          )
        )
      )
      .orderBy(faqTemplatesSchema.category, faqTemplatesSchema.displayOrder);

    console.log(`Loaded ${templates.length} FAQ templates`);
    return {
      success: true,
      data: templates
    };
  } catch (error) {
    console.error('Error loading FAQ templates:', error);
    return {
      success: false,
      error: 'Failed to load FAQ templates',
      data: []
    };
  }
}

// Load FAQ answers for an organization
export async function loadFAQAnswers() {
  console.log('loadFAQAnswers server action called');
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      return {
        success: true,
        data: []
      };
    }

    const answers = await db
      .select()
      .from(faqAnswersSchema)
      .where(eq(faqAnswersSchema.organizationId, organization.id));

    console.log(`Loaded ${answers.length} FAQ answers`);
    return {
      success: true,
      data: answers
    };
  } catch (error) {
    console.error('Error loading FAQ answers:', error);
    return {
      success: false,
      error: 'Failed to load FAQ answers',
      data: []
    };
  }
}

// Save FAQ answers (both template-based and custom)
export async function saveFAQAnswers(answers: any[]) {
  console.log('saveFAQAnswers server action called', { answersCount: answers.length });
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      throw new Error('Organization not found');
    }

    // Delete existing answers
    await db
      .delete(faqAnswersSchema)
      .where(eq(faqAnswersSchema.organizationId, organization.id));

    // Insert new answers (only if answer is not empty)
    const answersToInsert = answers
      .filter(answer => answer.answer && answer.answer.trim() !== '')
      .map(answer => ({
        organizationId: organization.id,
        faqTemplateId: answer.faqTemplateId || null,
        question: answer.question,
        answer: answer.answer,
        category: answer.category || null,
        displayOrder: answer.displayOrder || 0,
        isVisible: answer.isVisible !== undefined ? answer.isVisible : true,
      }));

    if (answersToInsert.length > 0) {
      await db.insert(faqAnswersSchema).values(answersToInsert);
      console.log(`Inserted ${answersToInsert.length} FAQ answers`);
    }

    return {
      success: true,
      message: 'FAQ answers saved successfully'
    };
  } catch (error) {
    console.error('Error saving FAQ answers:', error);
    return {
      success: false,
      error: 'Failed to save FAQ answers'
    };
  }
}

// Delete a single FAQ answer
export async function deleteFAQAnswer(answerId: number) {
  console.log('deleteFAQAnswer server action called', { answerId });
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      throw new Error('Organization not found');
    }

    // Delete the answer (only if it belongs to this organization)
    await db
      .delete(faqAnswersSchema)
      .where(
        and(
          eq(faqAnswersSchema.id, answerId),
          eq(faqAnswersSchema.organizationId, organization.id)
        )
      );

    return {
      success: true,
      message: 'FAQ answer deleted successfully'
    };
  } catch (error) {
    console.error('Error deleting FAQ answer:', error);
    return {
      success: false,
      error: 'Failed to delete FAQ answer'
    };
  }
}

// Get merged FAQs for display (templates + answers)
export async function getMergedFAQs(businessCategory: string) {
  console.log('getMergedFAQs server action called', { businessCategory });
  try {
    const { userId } = await auth();
    if (!userId) {
      throw new Error('Unauthorized');
    }

    // Get organization ID
    const [organization] = await db
      .select()
      .from(organizationsSchema)
      .where(eq(organizationsSchema.userId, userId))
      .limit(1);

    if (!organization) {
      return {
        success: true,
        data: {
          templateBased: [],
          custom: []
        }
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
              eq(faqTemplatesSchema.businessCategory, businessCategory)
            )
          )
        )
      )
      .orderBy(faqTemplatesSchema.category, faqTemplatesSchema.displayOrder);

    // Get business's answers
    const answers = await db
      .select()
      .from(faqAnswersSchema)
      .where(
        and(
          eq(faqAnswersSchema.organizationId, organization.id),
          eq(faqAnswersSchema.isVisible, true)
        )
      );

    // Merge: templates with their answers
    const mergedFAQs = templates.map(template => {
      const answer = answers.find(a => a.faqTemplateId === template.id);
      return {
        templateId: template.id,
        question: template.question,
        answer: answer?.answer || null,
        answerId: answer?.id || null,
        category: template.category,
        placeholderHint: template.placeholderHint,
        isAnswered: !!answer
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
        isCustom: true
      }));

    return {
      success: true,
      data: {
        templateBased: mergedFAQs,
        custom: customFAQs
      }
    };
  } catch (error) {
    console.error('Error getting merged FAQs:', error);
    return {
      success: false,
      error: 'Failed to get FAQs',
      data: {
        templateBased: [],
        custom: []
      }
    };
  }
}

