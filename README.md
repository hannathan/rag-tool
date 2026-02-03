# RAG Tool - Document Q&A

A clean, simple document Q&A tool powered by Turbopuffer vector search and OpenAI.

## Features
- 📄 Upload documents (PDF, DOCX, TXT)
- 🔍 Automatic chunking and embedding
- 💬 RAG-powered Q&A with source citations
- 📁 Session-based namespaces (each session is isolated)
- 🕐 Chat history per session
- 🎨 Clean, non-technical user interface

## Local Development

```bash
# Install dependencies
npm install

# Create .env file
cp .env.example .env
# Edit .env with your API keys

# Run locally
npm start
# Visit http://localhost:3800
```

## Environment Variables

| Variable | Description |
|----------|-------------|
| `TURBOPUFFER_API_KEY` | Turbopuffer API key |
| `OPENAI_API_KEY` | OpenAI API key (for embeddings + GPT-4o) |
| `PORT` | Server port (default: 3800) |
| `NODE_ENV` | Environment (development/production) |

## Deploy to Railway

1. Push this repo to GitHub
2. Connect Railway to your GitHub repo
3. Add environment variables in Railway dashboard:
   - `TURBOPUFFER_API_KEY`
   - `OPENAI_API_KEY`
   - `NODE_ENV=production`
4. Railway will auto-detect and deploy

### Railway Volume (Persistent Data)

To persist the SQLite database:
1. In Railway, go to your service → Settings → Volumes
2. Add a volume mounted at `/app/data`
3. Redeploy

## Architecture

```
┌─────────────────────────────────────────────┐
│  Frontend (vanilla HTML/CSS/JS)             │
│  • Session management                       │
│  • Document upload (drag & drop)            │
│  • Chat interface                           │
└─────────────────────────────────────────────┘
                    │
                    ▼
┌─────────────────────────────────────────────┐
│  Backend (Express.js)                       │
│  • Document parsing (PDF, DOCX, TXT)        │
│  • Text chunking (1000 chars, 200 overlap)  │
│  • Embedding generation (text-embedding-3)  │
│  • Turbopuffer upsert/query                 │
│  • GPT-4o answer generation                 │
│  • SQLite metadata storage                  │
└─────────────────────────────────────────────┘
                    │
      ┌─────────────┼─────────────┐
      ▼             ▼             ▼
 Turbopuffer     OpenAI       SQLite
 (vectors)    (embed/chat)   (metadata)
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/namespaces` | List all sessions |
| POST | `/api/namespaces` | Create new session |
| GET | `/api/namespaces/:id` | Get session details |
| DELETE | `/api/namespaces/:id` | Delete session |
| POST | `/api/namespaces/:id/upload` | Upload documents |
| POST | `/api/namespaces/:id/query` | Ask question (RAG) |
| GET | `/api/namespaces/:id/history` | Get chat history |
| DELETE | `/api/namespaces/:id/history` | Clear chat history |
| GET | `/api/health` | Health check |

## Tech Stack

- **Vector DB**: Turbopuffer (serverless, object-storage based)
- **Embeddings**: OpenAI text-embedding-3-small (1536 dimensions)
- **LLM**: GPT-4o
- **Backend**: Express.js 5
- **Database**: SQLite (better-sqlite3)
- **Document Parsing**: pdf-parse, mammoth
