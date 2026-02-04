require('dotenv').config();
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { v4: uuidv4 } = require('uuid');
const Database = require('better-sqlite3');
const Turbopuffer = require('@turbopuffer/turbopuffer').default;
const OpenAI = require('openai');
const { PDFParse } = require('pdf-parse');
const mammoth = require('mammoth');
const XLSX = require('xlsx');

const app = express();
const PORT = process.env.PORT || 3800;

// Middleware
app.use(cors());
app.use(express.json({ limit: '50mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// File upload config
const upload = multer({ 
  dest: 'uploads/',
  limits: { fileSize: 50 * 1024 * 1024 } // 50MB
});

// Initialize clients - Oregon region (closest to SoCal)
const tpuf = new Turbopuffer({ 
  apiKey: process.env.TURBOPUFFER_API_KEY,
  region: 'gcp-us-west1'
});
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Database setup
const dbPath = process.env.NODE_ENV === 'production' 
  ? '/app/data/rag.db' 
  : path.join(__dirname, 'data', 'rag.db');

// Ensure data directory exists
const dataDir = path.dirname(dbPath);
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

const db = new Database(dbPath);

db.exec(`
  CREATE TABLE IF NOT EXISTS namespaces (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT,
    document_count INTEGER DEFAULT 0,
    chunk_count INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    namespace_id TEXT NOT NULL,
    filename TEXT NOT NULL,
    file_type TEXT,
    file_size INTEGER,
    chunk_count INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (namespace_id) REFERENCES namespaces(id)
  );

  CREATE TABLE IF NOT EXISTS chat_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    namespace_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    sources TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (namespace_id) REFERENCES namespaces(id)
  );
`);

// =====================
// UTILITY FUNCTIONS
// =====================

// Chunk text into smaller pieces with page tracking
function chunkTextWithPages(pages, maxChunkSize = 1000, overlap = 200) {
  const chunks = [];
  
  for (const pageData of pages) {
    const { page, text } = pageData;
    if (!text || text.trim().length < 20) continue;
    
    const sentences = text.split(/(?<=[.!?])\s+/);
    let currentChunk = '';
    
    for (const sentence of sentences) {
      if ((currentChunk + sentence).length > maxChunkSize && currentChunk) {
        chunks.push({ text: currentChunk.trim(), page });
        const words = currentChunk.split(' ');
        const overlapWords = words.slice(-Math.floor(overlap / 5));
        currentChunk = overlapWords.join(' ') + ' ' + sentence;
      } else {
        currentChunk += (currentChunk ? ' ' : '') + sentence;
      }
    }
    
    if (currentChunk.trim().length > 50) {
      chunks.push({ text: currentChunk.trim(), page });
    }
  }
  
  return chunks;
}

// Generate embeddings
async function generateEmbeddings(texts) {
  const response = await openai.embeddings.create({
    model: 'text-embedding-3-small',
    input: texts,
  });
  return response.data.map(d => d.embedding);
}

// Parse document based on type - returns { text, pages } where pages is array of {page, text}
async function parseDocument(filePath, mimeType, filename) {
  const buffer = fs.readFileSync(filePath);
  const ext = filename ? filename.split('.').pop().toLowerCase() : '';
  
  if (mimeType === 'application/pdf' || ext === 'pdf') {
    const parser = new PDFParse({ data: buffer });
    const result = await parser.getText();
    // Try to get per-page text
    const pages = [];
    if (result.pages) {
      for (let i = 0; i < result.pages.length; i++) {
        pages.push({ page: i + 1, text: result.pages[i]?.text || '' });
      }
    } else {
      // Fallback: treat whole document as page 1
      pages.push({ page: 1, text: result.text });
    }
    return { text: result.text, pages };
  } else if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx') {
    const result = await mammoth.extractRawText({ buffer });
    return { text: result.value, pages: [{ page: 1, text: result.value }] };
  } else if (mimeType === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' || ext === 'xlsx' || ext === 'xls') {
    // Excel file - treat each sheet as a "page"
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    let text = '';
    const pages = [];
    for (let i = 0; i < workbook.SheetNames.length; i++) {
      const sheetName = workbook.SheetNames[i];
      const sheet = workbook.Sheets[sheetName];
      const sheetText = `Sheet: ${sheetName}\n${XLSX.utils.sheet_to_txt(sheet)}`;
      text += '\n' + sheetText;
      pages.push({ page: i + 1, text: sheetText, sheetName });
    }
    return { text, pages };
  } else if (ext === 'csv') {
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const sheet = workbook.Sheets[workbook.SheetNames[0]];
    const text = XLSX.utils.sheet_to_txt(sheet);
    return { text, pages: [{ page: 1, text }] };
  } else if (mimeType === 'text/plain' || mimeType === 'text/markdown' || ext === 'txt' || ext === 'md') {
    const text = buffer.toString('utf-8');
    return { text, pages: [{ page: 1, text }] };
  } else {
    // Try as text
    return buffer.toString('utf-8');
  }
}

// =====================
// NAMESPACE ROUTES
// =====================

// List all namespaces
app.get('/api/namespaces', (req, res) => {
  const namespaces = db.prepare(`
    SELECT * FROM namespaces ORDER BY updated_at DESC
  `).all();
  res.json({ namespaces });
});

// Create namespace
app.post('/api/namespaces', (req, res) => {
  const { name, description } = req.body;
  if (!name) return res.status(400).json({ error: 'Name required' });
  
  const id = `ns-${uuidv4().slice(0, 8)}`;
  
  db.prepare(`
    INSERT INTO namespaces (id, name, description) VALUES (?, ?, ?)
  `).run(id, name, description || null);
  
  const namespace = db.prepare('SELECT * FROM namespaces WHERE id = ?').get(id);
  res.json({ namespace });
});

// Get namespace details
app.get('/api/namespaces/:id', (req, res) => {
  const namespace = db.prepare('SELECT * FROM namespaces WHERE id = ?').get(req.params.id);
  if (!namespace) return res.status(404).json({ error: 'Namespace not found' });
  
  const documents = db.prepare('SELECT * FROM documents WHERE namespace_id = ? ORDER BY created_at DESC').all(req.params.id);
  res.json({ namespace, documents });
});

// Delete namespace
app.delete('/api/namespaces/:id', async (req, res) => {
  const namespace = db.prepare('SELECT * FROM namespaces WHERE id = ?').get(req.params.id);
  if (!namespace) return res.status(404).json({ error: 'Namespace not found' });
  
  try {
    // Delete from Turbopuffer
    const ns = tpuf.namespace(req.params.id);
    await ns.deleteAll();
  } catch (e) {
    console.log('Turbopuffer delete error (may not exist):', e.message);
  }
  
  // Delete from local DB
  db.prepare('DELETE FROM chat_history WHERE namespace_id = ?').run(req.params.id);
  db.prepare('DELETE FROM documents WHERE namespace_id = ?').run(req.params.id);
  db.prepare('DELETE FROM namespaces WHERE id = ?').run(req.params.id);
  
  res.json({ success: true });
});

// =====================
// DOCUMENT ROUTES
// =====================

// Upload documents to namespace
app.post('/api/namespaces/:id/upload', upload.array('files', 20), async (req, res) => {
  const namespace = db.prepare('SELECT * FROM namespaces WHERE id = ?').get(req.params.id);
  if (!namespace) return res.status(404).json({ error: 'Namespace not found' });
  
  if (!req.files || req.files.length === 0) {
    return res.status(400).json({ error: 'No files uploaded' });
  }
  
  const results = [];
  const ns = tpuf.namespace(req.params.id);
  let totalChunks = 0;
  
  for (const file of req.files) {
    try {
      console.log(`Processing: ${file.originalname} (${file.mimetype})`);
      
      // Parse document - returns { text, pages }
      const parsed = await parseDocument(file.path, file.mimetype, file.originalname);
      console.log(`Extracted text length: ${parsed?.text?.length || 0} chars, ${parsed?.pages?.length || 0} pages`);
      
      if (!parsed?.text || parsed.text.trim().length < 50) {
        console.log(`No content or too short`);
        results.push({ filename: file.originalname, error: 'No content extracted - PDF may be scanned/image-based' });
        continue;
      }
      
      // Chunk text with page tracking
      const chunks = chunkTextWithPages(parsed.pages);
      console.log(`Created ${chunks.length} chunks`);
      
      if (chunks.length === 0) {
        results.push({ filename: file.originalname, error: 'No content extracted after chunking' });
        continue;
      }
      
      // Generate embeddings in batches
      const batchSize = 100;
      const allRows = [];
      
      for (let i = 0; i < chunks.length; i += batchSize) {
        const batchChunks = chunks.slice(i, i + batchSize);
        const embeddings = await generateEmbeddings(batchChunks.map(c => c.text));
        
        for (let j = 0; j < batchChunks.length; j++) {
          allRows.push({
            id: uuidv4(),
            vector: embeddings[j],
            text: batchChunks[j].text,
            filename: file.originalname,
            page: batchChunks[j].page,
            chunk_index: i + j,
          });
        }
      }
      
      // Upsert to Turbopuffer
      await ns.write({
        upsert_rows: allRows,
        distance_metric: 'cosine_distance',
      });
      
      // Save document record
      const docId = uuidv4();
      db.prepare(`
        INSERT INTO documents (id, namespace_id, filename, file_type, file_size, chunk_count)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(docId, req.params.id, file.originalname, file.mimetype, file.size, chunks.length);
      
      totalChunks += chunks.length;
      results.push({ 
        filename: file.originalname, 
        chunks: chunks.length,
        success: true 
      });
      
    } catch (err) {
      console.error(`Error processing ${file.originalname}:`, err);
      results.push({ filename: file.originalname, error: err.message });
    } finally {
      // Clean up uploaded file
      fs.unlinkSync(file.path);
    }
  }
  
  // Update namespace stats
  const docCount = db.prepare('SELECT COUNT(*) as count FROM documents WHERE namespace_id = ?').get(req.params.id).count;
  const chunkSum = db.prepare('SELECT SUM(chunk_count) as total FROM documents WHERE namespace_id = ?').get(req.params.id).total || 0;
  
  db.prepare(`
    UPDATE namespaces SET document_count = ?, chunk_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
  `).run(docCount, chunkSum, req.params.id);
  
  res.json({ results, totalChunks });
});

// =====================
// CHAT / Q&A ROUTES
// =====================

// Query namespace (RAG)
app.post('/api/namespaces/:id/query', async (req, res) => {
  const namespace = db.prepare('SELECT * FROM namespaces WHERE id = ?').get(req.params.id);
  if (!namespace) return res.status(404).json({ error: 'Namespace not found' });
  
  const { question } = req.body;
  if (!question) return res.status(400).json({ error: 'Question required' });
  
  try {
    // Generate embedding for question
    const [questionEmbedding] = await generateEmbeddings([question]);
    
    // Query Turbopuffer
    const ns = tpuf.namespace(req.params.id);
    const results = await ns.query({
      rank_by: ['vector', 'ANN', questionEmbedding],
      top_k: 4,
      include_attributes: true,  // Get all attributes (page may not exist on old docs)
    });
    
    if (!results.rows || results.rows.length === 0) {
      return res.json({ 
        answer: "I couldn't find any relevant information in the uploaded documents to answer your question.",
        sources: []
      });
    }
    
    // Build context from retrieved chunks with page numbers
    const context = results.rows.map((row, i) => 
      `[Source ${i + 1}: ${row.filename}, Page ${row.page || 1}]\n${row.text}`
    ).join('\n\n---\n\n');
    
    // Get chat history for context
    const history = db.prepare(`
      SELECT role, content FROM chat_history 
      WHERE namespace_id = ? 
      ORDER BY created_at DESC LIMIT 10
    `).all(req.params.id).reverse();
    
    // Generate answer with GPT-4o
    const messages = [
      {
        role: 'system',
        content: `You are a helpful assistant that answers questions based on the provided document context. 
Always base your answers on the context provided. If the context doesn't contain enough information to answer the question, say so.
Be concise but thorough. Cite which source documents you're drawing from when relevant.`
      },
      ...history.map(h => ({ role: h.role, content: h.content })),
      {
        role: 'user',
        content: `Context from documents:\n\n${context}\n\n---\n\nQuestion: ${question}`
      }
    ];
    
    const completion = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages,
      temperature: 0.3,
      max_tokens: 1000,
    });
    
    const answer = completion.choices[0].message.content;
    
    // Save to chat history with page numbers
    const sources = results.rows.map(r => ({
      filename: r.filename,
      page: r.page || 1,
      chunk_index: r.chunk_index,
      distance: r['$dist'],
      preview: r.text.slice(0, 200) + '...'
    }));
    
    db.prepare(`
      INSERT INTO chat_history (namespace_id, role, content) VALUES (?, 'user', ?)
    `).run(req.params.id, question);
    
    db.prepare(`
      INSERT INTO chat_history (namespace_id, role, content, sources) VALUES (?, 'assistant', ?, ?)
    `).run(req.params.id, answer, JSON.stringify(sources));
    
    res.json({ answer, sources });
    
  } catch (err) {
    console.error('Query error:', err);
    res.status(500).json({ error: err.message });
  }
});

// Get chat history
app.get('/api/namespaces/:id/history', (req, res) => {
  const history = db.prepare(`
    SELECT * FROM chat_history WHERE namespace_id = ? ORDER BY created_at ASC
  `).all(req.params.id);
  
  res.json({ history: history.map(h => ({
    ...h,
    sources: h.sources ? JSON.parse(h.sources) : null
  }))});
});

// Clear chat history
app.delete('/api/namespaces/:id/history', (req, res) => {
  db.prepare('DELETE FROM chat_history WHERE namespace_id = ?').run(req.params.id);
  res.json({ success: true });
});

// =====================
// HEALTH CHECK
// =====================

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Serve frontend for all other routes (Express 5 syntax)
app.get('/{*path}', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start server
app.listen(PORT, () => {
  console.log(`RAG Tool server running on port ${PORT}`);
});
