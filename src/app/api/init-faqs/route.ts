import { initializeFAQTemplates } from '@/app/actions/faqs';

export async function GET() {
  try {
    console.log('Starting FAQ template initialization...');
    const result = await initializeFAQTemplates();
    
    console.log('Initialization result:', result);
    
    return Response.json({
      success: result.success,
      message: result.message || result.error,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error initializing FAQ templates:', error);
    return Response.json({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
      timestamp: new Date().toISOString()
    }, { status: 500 });
  }
}

