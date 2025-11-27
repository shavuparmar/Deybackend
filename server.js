import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import multer from 'multer';
import sharp from 'sharp';
import QRCode from 'qrcode';
import pdfParse from 'pdf-parse';
import { Document, Packer, Paragraph, TextRun } from 'docx';
import mammoth from 'mammoth';
import PDFDocument from 'pdfkit';
import gTTS from 'gtts';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 4242;
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ?.split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

if (allowedOrigins?.length) {
  app.use(
    cors({
      origin: allowedOrigins,
      credentials: true,
    })
  );
} else {
  app.use(cors());
}

app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 }, // 50MB
});

// Optional Supabase client (used for Temp Mail persistence)
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

let supabase = null;
if (supabaseUrl && supabaseServiceRoleKey) {
  supabase = createClient(supabaseUrl, supabaseServiceRoleKey);
  console.log('✅ Supabase connected');
} else {
  console.log('ℹ️  Supabase credentials not provided. Using in-memory temp mail store.');
}

const tempEmailStore = new Map();

const emailDomains = [
  'tempmail.dev',
  'tempmail.tools',
  'mailinbox.dev',
  'sandboxmail.io',
  'previewmail.io',
];

const generateTempEmail = () => {
  const random = Math.random().toString(36).slice(2, 10);
  const domain = emailDomains[Math.floor(Math.random() * emailDomains.length)];
  return `${random}@${domain}`;
};

const otpPatterns = [
  /\b\d{4,8}\b/g,
  /OTP[:\s]+(\d{4,8})/gi,
  /code[:\s]+(\d{4,8})/gi,
  /verification[:\s]+code[:\s]+(\d{4,8})/gi,
  /Your\s+code\s+is[:\s]+(\d{4,8})/gi,
];

const extractOtp = (text = '') => {
  for (const pattern of otpPatterns) {
    const matches = text.match(pattern);
    if (matches?.length) {
      const [otp] = matches;
      const digits = otp.replace(/\D/g, '');
      if (digits.length >= 4 && digits.length <= 8) {
        return digits;
      }
    }
  }
  return null;
};

const persistEmail = async (payload) => {
  const record = {
    email: payload.email,
    messages: payload.messages || [],
    otp_codes: payload.otpCodes || [],
    created_at: payload.createdAt || new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  if (supabase) {
    const { error } = await supabase.from('temp_emails').upsert(record);
    if (!error) {
      return;
    }
    console.error('Supabase upsert error:', error);
  }
  tempEmailStore.set(payload.email, {
    email: record.email,
    messages: record.messages,
    otpCodes: record.otp_codes,
    createdAt: record.created_at,
    updatedAt: record.updated_at,
  });
};

const getEmailPayload = async (email) => {
  if (supabase) {
    const { data, error } = await supabase.from('temp_emails').select('*').eq('email', email).single();
    if (!error && data) {
      return {
        email: data.email,
        messages: data.messages || [],
        otpCodes: data.otp_codes || [],
        createdAt: data.created_at,
        updatedAt: data.updated_at,
      };
    }
  }
  return tempEmailStore.get(email);
};

const deleteEmailPayload = async (email) => {
  if (supabase) {
    const { error } = await supabase.from('temp_emails').delete().eq('email', email);
    if (error) {
      console.error('Supabase delete error:', error);
    }
  }
  tempEmailStore.delete(email);
};

app.post('/api/tempmail/create', async (_req, res) => {
  const email = generateTempEmail();
  const payload = {
    email,
    messages: [],
    otpCodes: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  await persistEmail(payload);

  res.json({
    success: true,
    email,
    createdAt: payload.createdAt,
  });
});

app.get('/api/tempmail/messages', async (req, res) => {
  const { email } = req.query;
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email is required' });
  }

  const payload = await getEmailPayload(email);
  if (!payload) {
    return res.status(404).json({ success: false, error: 'Email not found' });
  }

  res.json({
    success: true,
    email,
    messages: payload.messages || [],
    otpCodes: payload.otpCodes || [],
  });
});

app.post('/api/tempmail/test-message', async (req, res) => {
  const { email, subject, body, from } = req.body;
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email is required' });
  }

  const payload = (await getEmailPayload(email)) || {
    email,
    messages: [],
    otpCodes: [],
    createdAt: new Date().toISOString(),
  };

  const message = {
    id: Date.now().toString(),
    from: from || 'noreply@example.com',
    subject: subject || 'Test Email',
    body: body || 'This is a test email for the Deyzora Temp Mail service.',
    receivedAt: new Date().toISOString(),
    read: false,
  };

  payload.messages = [...(payload.messages || []), message];

  const otp = extractOtp(`${subject} ${body}`);
  if (otp) {
    payload.otpCodes = [
      ...(payload.otpCodes || []),
      {
        code: otp,
        from: message.from,
        receivedAt: message.receivedAt,
      },
    ];
  }

  await persistEmail({
    email,
    messages: payload.messages,
    otpCodes: payload.otpCodes,
    createdAt: payload.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

  res.json({ success: true, message: 'Message added' });
});

app.delete('/api/tempmail/delete', async (req, res) => {
  const { email } = req.query;
  if (!email) {
    return res.status(400).json({ success: false, error: 'Email is required' });
  }

  await deleteEmailPayload(email);
  res.json({ success: true, message: 'Email deleted successfully' });
});

app.post('/api/image/convert', upload.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'Image file is required' });
  }

  try {
    const format = (req.body.format || 'jpg').toLowerCase();
    const quality = Math.min(Math.max(parseInt(req.body.quality, 10) || 90, 1), 100);

    let pipeline = sharp(req.file.buffer);

    switch (format) {
      case 'png':
        pipeline = pipeline.png({ quality });
        break;
      case 'webp':
        pipeline = pipeline.webp({ quality });
        break;
      case 'gif':
        pipeline = pipeline.gif();
        break;
      case 'bmp':
        pipeline = pipeline.bmp();
        break;
      case 'jpg':
      case 'jpeg':
      default:
        pipeline = pipeline.jpeg({ quality });
        break;
    }

    const buffer = await pipeline.toBuffer();
    res.setHeader('Content-Type', `image/${format === 'jpg' ? 'jpeg' : format}`);
    res.setHeader('Content-Disposition', `attachment; filename="converted.${format}"`);
    res.send(buffer);
  } catch (error) {
    console.error('Image conversion error:', error);
    res.status(500).json({ success: false, error: 'Failed to convert image' });
  }
});

app.post('/api/image/compress', upload.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'Image file is required' });
  }

  try {
    const quality = Math.min(Math.max(parseInt(req.body.quality, 10) || 80, 1), 100);
    const maxWidth = parseInt(req.body.maxWidth, 10) || 1920;

    let pipeline = sharp(req.file.buffer);
    const metadata = await pipeline.metadata();

    if (metadata.width && metadata.width > maxWidth) {
      pipeline = pipeline.resize({ width: maxWidth, withoutEnlargement: true });
    }

    if (metadata.format === 'png') {
      pipeline = pipeline.png({ quality, compressionLevel: 9 });
    } else if (metadata.format === 'webp') {
      pipeline = pipeline.webp({ quality });
    } else {
      pipeline = pipeline.jpeg({ quality, mozjpeg: true });
    }

    const buffer = await pipeline.toBuffer();
    res.setHeader('Content-Type', `image/${metadata.format || 'jpeg'}`);
    res.setHeader('Content-Disposition', `attachment; filename="compressed.${metadata.format || 'jpg'}"`);
    res.send(buffer);
  } catch (error) {
    console.error('Image compression error:', error);
    res.status(500).json({ success: false, error: 'Failed to compress image' });
  }
});

app.post('/api/pdf/convert-to-word', upload.single('pdf'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'PDF file is required' });
  }

  try {
    const data = await pdfParse(req.file.buffer);
    const lines = data.text?.split('\n')?.filter((line) => line.trim()) || ['No text extracted'];

    const doc = new Document({
      sections: [
        {
          properties: {},
          children: lines.map((line) =>
            new Paragraph({
              children: [new TextRun(line)],
            })
          ),
        },
      ],
    });

    const buffer = await Packer.toBuffer(doc);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
    res.setHeader('Content-Disposition', 'attachment; filename="converted.docx"');
    res.send(buffer);
  } catch (error) {
    console.error('PDF to Word error:', error);
    res.status(500).json({ success: false, error: 'Failed to convert PDF to Word' });
  }
});

app.post('/api/word/convert-to-pdf', upload.single('word'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ success: false, error: 'Word document is required' });
  }

  try {
    const { value } = await mammoth.extractRawText({ buffer: req.file.buffer });
    const doc = new PDFDocument({ margin: 50 });
    const chunks = [];

    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => {
      const resultBuffer = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', 'attachment; filename="converted.pdf"');
      res.send(resultBuffer);
    });

    doc.fontSize(12).text(value || 'No text extracted from document.');
    doc.end();
  } catch (error) {
    console.error('Word to PDF error:', error);
    res.status(500).json({ success: false, error: 'Failed to convert Word to PDF' });
  }
});

app.post('/api/qrcode/generate', async (req, res) => {
  const { text, size } = req.body;
  if (!text) {
    return res.status(400).json({ success: false, error: 'Text is required' });
  }

  try {
    const png = await QRCode.toBuffer(text, {
      errorCorrectionLevel: 'H',
      width: Math.min(Math.max(parseInt(size, 10) || 300, 200), 600),
      margin: 2,
      color: {
        dark: '#000000',
        light: '#FFFFFF',
      },
    });

    res.setHeader('Content-Type', 'image/png');
    res.send(png);
  } catch (error) {
    console.error('QR Code generation error:', error);
    res.status(500).json({ success: false, error: 'Failed to generate QR code' });
  }
});

app.post('/api/tts/generate', async (req, res) => {
  const { text, voice } = req.body;
  if (!text) {
    return res.status(400).json({ success: false, error: 'Text is required' });
  }

  try {
    const language = voice?.split('-')[0] || 'en';
    const tts = new gTTS(text, language);
    const chunks = [];

    const stream = tts.stream();
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      const buffer = Buffer.concat(chunks);
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Content-Disposition', 'attachment; filename="speech.mp3"');
      res.send(buffer);
    });
    stream.on('error', (error) => {
      console.error('TTS stream error:', error);
      res.status(500).json({ success: false, error: 'Failed to generate speech audio' });
    });
  } catch (error) {
    console.error('TTS generation error:', error);
    res.status(500).json({ success: false, error: 'Failed to generate speech audio' });
  }
});

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    supabase: Boolean(supabase),
  });
});

app.use((err, _req, res, _next) => {
  console.error('Unhandled error:', err);
  const message = err.message || 'Internal server error';
  res.status(500).json({ success: false, error: message });
});

app.listen(PORT, () => {
  console.log(`🚀 Deyzora API listening on http://localhost:${PORT}`);
});

