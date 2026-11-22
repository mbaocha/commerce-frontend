-- Migration: Ensure faq_answers.question is always stored for vector search
-- This migration ensures question is always stored in faq_answers for all FAQs
-- (both template-based and custom) to enable vector search without JOINs.
-- faq_answers becomes the complete, per-organization FAQ table.

-- Step 1: Update existing template-based FAQs to copy question from template
-- This ensures all FAQs have question stored for vector embedding
UPDATE faq_answers
SET question = (
  SELECT ft.question 
  FROM faq_templates ft 
  WHERE ft.id = faq_answers.faq_template_id
)
WHERE faq_answers.faq_template_id IS NOT NULL 
  AND (faq_answers.question IS NULL OR faq_answers.question = '');

-- Step 2: Ensure the column is NOT NULL (should already be, but making sure)
ALTER TABLE faq_answers
  ALTER COLUMN question SET NOT NULL;

-- Note: This ensures faq_answers is a complete, per-organization FAQ table
-- ready for vector search - all FAQs have question + answer stored together

