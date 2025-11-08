'use client';

import React, { useEffect, useState } from 'react';

import { loadOrganization } from '@/app/actions/organization';

type Mode = 'onboarding' | 'settings';

type FAQsFormProps = {
  mode?: Mode;
};

export default function FAQsForm(props: FAQsFormProps) {
  const { mode = 'settings' } = props;

  const [faqTemplates, setFaqTemplates] = useState<any[]>([]);
  const [faqAnswers, setFaqAnswers] = useState<{ [key: number]: string }>({});
  const [customFAQs, setCustomFAQs] = useState<Array<{ question: string; answer: string; category: string }>>([]);
  const [expandedFAQs, setExpandedFAQs] = useState<{ [key: string]: boolean }>({});
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingData, setIsLoadingData] = useState(true);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');

  useEffect(() => {
    async function loadData() {
      setIsLoadingData(true);
      try {
        // Load organization to get business category
        const orgResult = await loadOrganization();
        const businessCategory = (orgResult.success && orgResult.data?.businessCategory)
          ? orgResult.data.businessCategory
          : 'general';

        // Load FAQ templates and answers
        const [faqTemplatesResult, faqAnswersResult] = await Promise.all([
          (async () => {
            const { loadFAQTemplates } = await import('@/app/actions/faqs');
            return loadFAQTemplates(businessCategory);
          })(),
          (async () => {
            const { loadFAQAnswers } = await import('@/app/actions/faqs');
            return loadFAQAnswers();
          })(),
        ]);

        if (faqTemplatesResult.success) {
          setFaqTemplates(faqTemplatesResult.data || []);
        }

        if (faqAnswersResult.success && faqAnswersResult.data) {
          const answersMap: { [key: number]: string } = {};
          const customFAQsList: Array<{ question: string; answer: string; category: string }> = [];

          faqAnswersResult.data.forEach((answer: any) => {
            if (answer.faqTemplateId) {
              answersMap[answer.faqTemplateId] = answer.answer;
            } else {
              customFAQsList.push({
                question: answer.question,
                answer: answer.answer,
                category: answer.category || 'general',
              });
            }
          });

          setFaqAnswers(answersMap);
          if (customFAQsList.length > 0) {
            setCustomFAQs(customFAQsList);
          }
        }
      } catch (error) {
        console.error('Error loading FAQs:', error);
      } finally {
        setIsLoadingData(false);
      }
    }

    loadData();
  }, []);

  const toggleFAQ = (category: string) => {
    setExpandedFAQs(prev => ({
      ...prev,
      [category]: !prev[category],
    }));
  };

  const addFAQ = () => {
    const newFAQ = {
      question: '',
      answer: '',
      category: 'general',
    };
    setCustomFAQs(prev => [...prev, newFAQ]);
  };

  const deleteFAQ = (index: number) => {
    setCustomFAQs(prev => prev.filter((_, i) => i !== index));
  };

  const saveFAQs = async () => {
    if (isLoading || saveStatus === 'saving') {
      return;
    }

    try {
      setIsLoading(true);
      setSaveStatus('saving');

      const answers: any[] = [];

      // Add template-based answers
      faqTemplates.forEach((template: any) => {
        const answer = faqAnswers[template.id];
        if (answer && answer.trim() !== '') {
          answers.push({
            faqTemplateId: template.id,
            question: template.question,
            answer,
            category: template.category,
            displayOrder: template.displayOrder,
          });
        }
      });

      // Add custom FAQs
      customFAQs.forEach((faq, index) => {
        if (faq.question.trim() !== '' && faq.answer.trim() !== '') {
          answers.push({
            faqTemplateId: null,
            question: faq.question.trim(),
            answer: faq.answer.trim(),
            category: faq.category || 'general',
            displayOrder: faqTemplates.length + index,
          });
        }
      });

      const { saveFAQAnswers } = await import('@/app/actions/faqs');
      const result = await saveFAQAnswers(answers);

      if (result.success) {
        setSaveStatus('saved');
        setTimeout(() => {
          setSaveStatus('idle');
        }, 2000);
      } else {
        throw new Error(result.error);
      }
    } catch (error: any) {
      console.error('Error saving FAQs:', error);
      setSaveStatus('error');
      setTimeout(() => {
        setSaveStatus('idle');
      }, 3000);
    } finally {
      setIsLoading(false);
    }
  };

  const title = mode === 'onboarding' ? 'FAQ Setup' : 'FAQs';

  if (isLoadingData) {
    return (
      <div>
        <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>
        <div className="rounded-lg border border-border bg-card p-8 text-center">
          <p className="text-muted-foreground">Loading FAQ templates...</p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <h3 className="mb-4 text-lg font-semibold text-foreground">{title}</h3>

      {/* Relevance explanation card - shown in both onboarding and settings */}
      <div className="mb-6 rounded-lg border border-blue-200 bg-blue-50 p-4 md:p-5">
        <div className="flex items-start space-x-3">
          <div className="shrink-0">
            <div className="flex size-10 items-center justify-center rounded-full bg-blue-100">
              <svg className="size-5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 10h.01M12 10h.01M16 10h.01M9 16H5a2 2 0 01-2-2V6a2 2 0 012-2h14a2 2 0 012 2v8a2 2 0 01-2 2h-5l-5 5v-5z" />
              </svg>
            </div>
          </div>
          <div className="flex-1">
            <h4 className="mb-2 text-base font-semibold text-blue-900">Why These FAQs Matter</h4>
            <p className="mb-3 text-sm leading-relaxed text-blue-800">
              Your
              {' '}
              <strong>WhatsApp AI agent</strong>
              {' '}
              uses all answers you provide here to automatically respond to customer questions 24/7.
              When customers message your WhatsApp number, the AI assistant instantly references these FAQs to provide accurate, consistent answers—even when you're not available!
            </p>
            <div className="rounded-md border border-blue-200 bg-white/70 p-3">
              <p className="text-xs text-blue-900">
                <strong>💡 Pro Tip:</strong>
                {' '}
                Complete and detailed answers help your AI agent better serve customers about payment methods, service details, business policies, and general information.
              </p>
            </div>
          </div>
        </div>
      </div>

      {mode === 'onboarding' && (
        <p className="mb-4 text-muted-foreground">Answer common customer questions below. We've grouped them into categories. You can also add your own at the bottom.</p>
      )}

      <div className="mb-6 rounded-lg border border-border bg-card p-2 md:p-4">
        {/* Dynamically render FAQ categories */}
        {['general', 'payments', 'services', 'policies'].map((category) => {
          const categoryTemplates = faqTemplates.filter((t: any) => t.category === category);
          if (categoryTemplates.length === 0) {
            return null;
          }

          return (
            <div key={category} className="accordion mb-3 overflow-hidden rounded-xl ring-1 ring-border last:mb-0">
              <button
                type="button"
                className="accordion-trigger flex w-full items-center justify-between bg-muted px-4 py-3 text-left font-semibold capitalize hover:bg-accent hover:text-accent-foreground"
                aria-expanded={expandedFAQs[category] || false}
                onClick={() => toggleFAQ(category)}
              >
                {category}
                {' '}
                <span className="ml-3 select-none">{expandedFAQs[category] ? '−' : '+'}</span>
              </button>
              <div className={`accordion-panel border-t border-border ${expandedFAQs[category] ? 'block' : 'hidden'}`}>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <tbody className="divide-y divide-border">
                      {categoryTemplates.map((template: any) => (
                        <tr key={template.id}>
                          <td className="w-[45%] px-3 py-2">
                            <p className="font-medium text-foreground">{template.question}</p>
                          </td>
                          <td className="px-3 py-2">
                            <textarea
                              rows={3}
                              placeholder={template.placeholderHint || 'Enter your answer...'}
                              value={faqAnswers[template.id] || ''}
                              onChange={(e) => {
                                setFaqAnswers(prev => ({
                                  ...prev,
                                  [template.id]: e.target.value,
                                }));
                              }}
                              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                            >
                            </textarea>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Custom FAQs */}
      <div className="rounded-lg border border-border bg-card p-6 md:p-8">
        <div className="mb-4 flex items-center justify-between">
          <h4 className="text-base font-semibold text-card-foreground">Your Own FAQs</h4>
          <div className="rounded bg-muted px-2 py-1 text-xs text-muted-foreground">
            {(() => {
              const answeredCount = Object.values(faqAnswers).filter(a => a && a.trim() !== '').length;
              const totalCount = faqTemplates.length;
              return `${answeredCount}/${totalCount} answered`;
            })()}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="px-3 py-2 text-left font-medium">Question</th>
                <th className="px-3 py-2 text-left font-medium">Answer</th>
                <th className="px-3 py-2 text-left font-medium">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {customFAQs.map((faq, index) => (
                <tr key={index}>
                  <td className="px-3 py-2">
                    <input
                      type="text"
                      placeholder="Enter your question..."
                      value={faq.question}
                      onChange={(e) => {
                        const updated = [...customFAQs];
                        if (updated[index]) {
                          updated[index].question = e.target.value;
                          setCustomFAQs(updated);
                        }
                      }}
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <textarea
                      rows={2}
                      placeholder="Enter your answer..."
                      value={faq.answer}
                      onChange={(e) => {
                        const updated = [...customFAQs];
                        if (updated[index]) {
                          updated[index].answer = e.target.value;
                          setCustomFAQs(updated);
                        }
                      }}
                      className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                    >
                    </textarea>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      onClick={() => deleteFAQ(index)}
                      className="rounded-md bg-destructive px-2 py-1 text-xs text-destructive-foreground hover:bg-destructive/90"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4">
          <button
            onClick={addFAQ}
            className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground ring-offset-background transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
          >
            + Add Question
          </button>
        </div>
      </div>

      {/* Save button and status - outside the table card */}
      <div className="mt-6">
        <button
          onClick={saveFAQs}
          disabled={isLoading}
          className="inline-flex h-10 items-center justify-center whitespace-nowrap rounded-md bg-secondary px-4 py-2 text-sm font-medium text-secondary-foreground ring-offset-background transition-colors hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
        >
          {isLoading
            ? (
                <>
                  <div className="mr-2 size-4 animate-spin rounded-full border-2 border-secondary-foreground border-t-transparent"></div>
                  <span>Saving...</span>
                </>
              )
            : (
                <>
                  <span>💾</span>
                  <span className="ml-2">Save FAQs & Activate AI Agent</span>
                </>
              )}
        </button>
        {saveStatus === 'saved' && (
          <div className="mt-3 rounded-md border border-green-200 bg-green-50 p-3">
            <p className="text-sm font-medium text-green-700">
              ✅ FAQs saved successfully! Your WhatsApp AI agent can now use this information to answer customer questions.
            </p>
          </div>
        )}
        {saveStatus === 'error' && (
          <div className="mt-2 text-sm text-red-600">❌ Error saving FAQs</div>
        )}
      </div>
    </div>
  );
}
