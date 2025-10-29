'use client';

import React, { useEffect, useState } from 'react';
import { loadOrganization } from '@/app/actions/organization';

type Mode = 'onboarding' | 'settings';

interface FAQsFormProps {
  mode?: Mode;
}

export default function FAQsForm(props: FAQsFormProps) {
  const { mode = 'settings' } = props;
  
  const [faqTemplates, setFaqTemplates] = useState<any[]>([]);
  const [faqAnswers, setFaqAnswers] = useState<{[key: number]: string}>({});
  const [customFAQs, setCustomFAQs] = useState<Array<{question: string, answer: string, category: string}>>([]);
  const [expandedFAQs, setExpandedFAQs] = useState<{[key: string]: boolean}>({});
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
          })()
        ]);

        if (faqTemplatesResult.success) {
          setFaqTemplates(faqTemplatesResult.data || []);
        }

        if (faqAnswersResult.success && faqAnswersResult.data) {
          const answersMap: {[key: number]: string} = {};
          const customFAQsList: Array<{question: string, answer: string, category: string}> = [];
          
          faqAnswersResult.data.forEach((answer: any) => {
            if (answer.faqTemplateId) {
              answersMap[answer.faqTemplateId] = answer.answer;
            } else {
              customFAQsList.push({
                question: answer.question,
                answer: answer.answer,
                category: answer.category || 'general'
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
      [category]: !prev[category]
    }));
  };

  const addFAQ = () => {
    const newFAQ = {
      question: '',
      answer: '',
      category: 'general'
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
            answer: answer,
            category: template.category,
            displayOrder: template.displayOrder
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
            displayOrder: faqTemplates.length + index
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
        <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
        <div className="bg-card rounded-lg border border-border p-8 text-center">
          <p className="text-muted-foreground">Loading FAQ templates...</p>
        </div>
      </div>
    );
  }

  return (
    <div>
      <h3 className="text-lg font-semibold text-foreground mb-4">{title}</h3>
      {mode === 'onboarding' && (
        <p className="text-muted-foreground mb-4">Answer common customer questions below. We've grouped them into categories. You can also add your own at the bottom.</p>
      )}

      <div className="bg-card rounded-lg border border-border p-2 md:p-4 mb-6">
        {/* Dynamically render FAQ categories */}
        {['general', 'payments', 'services', 'policies'].map((category) => {
          const categoryTemplates = faqTemplates.filter((t: any) => t.category === category);
          if (categoryTemplates.length === 0) return null;

          return (
            <div key={category} className="accordion rounded-xl ring-1 ring-border overflow-hidden mb-3 last:mb-0">
              <button 
                type="button" 
                className="accordion-trigger w-full flex items-center justify-between bg-muted px-4 py-3 text-left font-semibold hover:bg-accent hover:text-accent-foreground capitalize" 
                aria-expanded={expandedFAQs[category] || false}
                onClick={() => toggleFAQ(category)}
              >
                {category} <span className="ml-3 select-none">{expandedFAQs[category] ? '−' : '+'}</span>
              </button>
              <div className={`accordion-panel border-t border-border ${expandedFAQs[category] ? 'block' : 'hidden'}`}>
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <tbody className="divide-y divide-border">
                      {categoryTemplates.map((template: any) => (
                        <tr key={template.id}>
                          <td className="w-[45%] px-3 py-2">{template.question}</td>
                          <td className="px-3 py-2">
                            <textarea 
                              rows={2} 
                              placeholder={template.placeholderHint || 'Enter your answer...'}
                              value={faqAnswers[template.id] || ''}
                              onChange={(e) => {
                                setFaqAnswers(prev => ({
                                  ...prev,
                                  [template.id]: e.target.value
                                }));
                              }}
                              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                            ></textarea>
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
      <div className="bg-card rounded-lg border border-border p-6 md:p-8">
        <h4 className="text-base font-semibold mb-4 text-card-foreground">Your Own FAQs</h4>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-muted text-muted-foreground">
              <tr className="border-b border-border">
                <th className="text-left font-medium px-3 py-2">Question</th>
                <th className="text-left font-medium px-3 py-2">Answer</th>
                <th className="text-left font-medium px-3 py-2">Actions</th>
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
                    ></textarea>
                  </td>
                  <td className="px-3 py-2">
                    <button
                      onClick={() => deleteFAQ(index)}
                      className="text-xs rounded-md bg-destructive text-destructive-foreground px-2 py-1 hover:bg-destructive/90"
                    >
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            onClick={addFAQ}
            className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-primary text-primary-foreground hover:bg-primary/90 h-10 px-4 py-2"
          >
            + Add Question
          </button>
          <button 
            onClick={saveFAQs}
            disabled={isLoading}
            className="inline-flex items-center justify-center whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 bg-secondary text-secondary-foreground hover:bg-secondary/80 h-10 px-4 py-2"
          >
            {isLoading ? 'Saving...' : 'Save FAQs'}
          </button>
        </div>
        {saveStatus === 'saved' && (
          <div className="mt-2 text-sm text-green-600">✅ FAQs saved successfully</div>
        )}
        {saveStatus === 'error' && (
          <div className="mt-2 text-sm text-red-600">❌ Error saving FAQs</div>
        )}
      </div>
    </div>
  );
}

