// Supabase Edge Function (Deno) - Keeps GEMINI_API_KEY and ADMIN_PASSCODE strictly server-side
import { serve } from 'https://deno.land/std@0.177.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.45.0';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  try {
    const geminiApiKey = Deno.env.get('GEMINI_API_KEY');
    const adminPasscode = Deno.env.get('ADMIN_PASSCODE') || 'prof2026';
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

    if (!geminiApiKey) {
      throw new Error('Missing GEMINI_API_KEY secret in Supabase Edge Function.');
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey);
    const body = await req.json();

    // 1. Admin Document Indexing
    if (body.mode === 'index_document') {
      if (body.passcode !== adminPasscode) {
        return new Response(JSON.stringify({ error: 'Invalid admin passcode' }), {
          status: 401,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const { document } = body;
      const { error } = await supabase.from('professor_documents').insert({
        course_id: document.courseId,
        title: document.title,
        content: document.content,
      });

      if (error) throw error;
      return new Response(JSON.stringify({ success: true }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // 2. Follow-up Q&A
    if (body.mode === 'followup') {
      const prompt = `You are MathMate AI, a university math tutor for ${body.course.name}.
Professor style rules: ${body.course.professorStyle}
Original Question: ${body.originalQuestion}
Previous Solution: ${JSON.stringify(body.currentSolution)}
Student Follow-up Question: ${body.followUpQuestion}
Respond clearly in ${body.language === 'ar' ? 'Arabic' : 'English'} using KaTeX ($...$ or $$...$$) for math.`;

      const aiRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${geminiApiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        }
      );
      const aiData = await aiRes.json();
      const reply = aiData.candidates?.[0]?.content?.parts?.[0]?.text || 'Unable to generate reply.';
      return new Response(JSON.stringify({ reply }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    // 3. Solve New Question with Professor RAG Style
    const referencesText = (body.references || [])
      .map((r: any, idx: number) => `[Reference ${idx + 1}: ${r.title}]\n${r.content}`)
      .join('\n\n');

    const systemPrompt = `You are MathMate AI – Learn Mathematics the Way Your Professor Teaches It.
Course: ${body.course.name} (${body.course.code})
Professor's Required Methodology & Notation:
${body.course.professorStyle}

Retrieved Professor Lecture Sheets & Solved Examples:
${referencesText || 'No uploaded sheets yet; use rigorous university textbook methodology.'}

STRICT RULES:
1. Follow the professor's exact sequence of steps, notation, and preferred technique.
2. Do NOT copy answers from references—apply the professor's solving pattern to the new problem.
3. Show every intermediate calculation clearly. Use KaTeX ($...$ for inline, $$...$$ for display math).
4. Respond in ${body.language === 'ar' ? 'Arabic (keeping math symbols in LaTeX)' : 'English'}.
5. Return ONLY valid JSON matching this schema:
{
  "given": "string",
  "required": "string",
  "relevantFormula": "string",
  "stepByStep": ["step 1", "step 2", "..."],
  "finalAnswer": "string",
  "additionalExplanation": "string"
}`;

    const parts: any[] = [{ text: `${systemPrompt}\n\nStudent Question:\n${body.question || 'Solve the attached image problem.'}` }];

    if (body.imageBase64) {
      const match = body.imageBase64.match(/^data:(image\/\w+);base64,(.+)$/);
      if (match) {
        parts.push({
          inlineData: {
            mimeType: match[1],
            data: match[2],
          },
        });
      }
    }

    const aiRes = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent?key=${geminiApiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: { responseMimeType: 'application/json' },
        }),
      }
    );

    const aiData = await aiRes.json();
    const rawText = aiData.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(rawText);

    return new Response(
      JSON.stringify({
        solution: {
          ...parsed,
          matchedExamples: (body.references || []).map((r: any) => ({
            title: r.title,
            snippet: r.content.slice(0, 220) + '...',
          })),
        },
      }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    );
  } catch (err: any) {
    return new Response(JSON.stringify({ error: err.message }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
