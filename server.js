require("dotenv").config();

const express = require("express");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = process.env.PORT || 3000;

const HAS_DB = Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_KEY);

// Never hang: every database call gives up after 8 seconds (a paused or unreachable Supabase project used to
// leave the page loading forever).
const supabase = HAS_DB
  ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_KEY, {
      auth: { persistSession: false },
      global: { fetch: (url, opts = {}) => fetch(url, { ...opts, signal: AbortSignal.timeout(8000) }) }
    })
  : null;

app.use(express.json());
app.use(express.static("public"));

// Open https://<your-site>/api/health in a browser to see what is wrong (it never shows your keys).
app.get("/api/health", async (req, res) => {
  const out = { server: "ok", supabaseUrlSet: Boolean(process.env.SUPABASE_URL), supabaseKeySet: Boolean(process.env.SUPABASE_KEY) };
  if (!HAS_DB) return res.status(503).json({ ...out, database: "not configured: add SUPABASE_URL and SUPABASE_KEY in Vercel > Settings > Environment Variables, then redeploy" });
  try {
    const { error } = await supabase.from("anonymous_sessions").select("session_id").limit(1);
    if (error) return res.status(500).json({ ...out, database: "error", message: String(error.message || error).slice(0, 200) });
    res.json({ ...out, database: "ok" });
  } catch (e) {
    res.status(504).json({ ...out, database: "unreachable (timeout): the Supabase project may be paused, or SUPABASE_URL is wrong", message: String(e.message || e).slice(0, 120) });
  }
});

app.use("/api", (req, res, next) => {
  if (!HAS_DB) return res.status(503).json({ error: "Server is missing SUPABASE_URL or SUPABASE_KEY" });
  next();
});


app.post("/api/session/create", async (req, res) => {
  try {
    const { sessionId, groupJid, createdAt } = req.body;

    if (!sessionId || !groupJid) {
      return res.status(400).json({
        error: "Missing sessionId or groupJid"
      });
    }

    const token = `${sessionId}_${Buffer.from(groupJid).toString("base64url")}_${Date.now()}_${Math.random().toString(16).slice(2)}`;

    const { error } = await supabase
      .from("anonymous_sessions")
      .insert({
        session_id: sessionId,
        group_jid: groupJid,
        token,
        active: true,
        created_at: createdAt || Date.now(),
        last_activity: Date.now()
      });

    if (error) throw error;

    res.json({
      success: true,
      sessionId,
      token
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Failed to create session"
    });
  }
});

app.get("/api/session/:token/status", async (req, res) => {
  try {
    const { data, error } = await supabase
      .from("anonymous_sessions")
      .select("session_id, active")
      .eq("token", req.params.token)
      .maybeSingle();

    if (error) throw error;

    if (!data || !data.active) {
      return res.json({
        exists: false,
        active: false
      });
    }

    res.json({
      exists: true,
      active: true,
      sessionId: data.session_id
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Failed to check session"
    });
  }
});


app.post("/api/session/end", async (req, res) => {
  try {
    const { sessionId } = req.body;

    if (!sessionId) {
      return res.status(400).json({
        error: "Missing sessionId"
      });
    }

    const { error } = await supabase
      .from("anonymous_sessions")
      .update({
        active: false,
        last_activity: Date.now()
      })
      .eq("session_id", sessionId);

    if (error) throw error;

    res.json({
      success: true
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Failed to end session"
    });
  }
});

app.post("/api/message/submit", async (req, res) => {
  try {
    const { sessionToken, message } = req.body;

    if (!sessionToken || !message) {
      return res.status(400).json({
        error: "Missing session token or message"
      });
    }

    const { data: session, error: sessionError } = await supabase
      .from("anonymous_sessions")
      .select("session_id, active")
      .eq("token", sessionToken)
      .maybeSingle();

    if (sessionError) throw sessionError;

    if (!session || !session.active) {
      return res.status(400).json({
        error: "Session has ended or expired"
      });
    }

    const { error } = await supabase
      .from("anonymous_messages")
      .insert({
        session_id: session.session_id,
        message: message.trim(),
        created_at: Date.now(),
        delivered: false
      });

    if (error) throw error;

    await supabase
      .from("anonymous_sessions")
      .update({
        last_activity: Date.now()
      })
      .eq("session_id", session.session_id);

    res.json({
      success: true
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Failed to submit message"
    });
  }
});


app.get("/api/messages/poll/:sessionId", async (req, res) => {
  try {
    const sessionId = req.params.sessionId;

    const { data: session, error: sessionError } = await supabase
      .from("anonymous_sessions")
      .select("session_id, active")
      .eq("session_id", sessionId)
      .maybeSingle();

    if (sessionError) throw sessionError;

    if (!session || !session.active) {
      return res.json({
        messages: []
      });
    }

    const { data: messages, error } = await supabase
      .from("anonymous_messages")
      .select("id, message, created_at")
      .eq("session_id", sessionId)
      .eq("delivered", false)
      .order("created_at", { ascending: true });

    if (error) throw error;

    const output = (messages || []).map((msg, index) => ({
      id: msg.id,
      message: msg.message,
      number: index + 1,
      created_at: msg.created_at
    }));

    if (messages && messages.length > 0) {
      const ids = messages.map(msg => msg.id);

      const { error: updateError } = await supabase
        .from("anonymous_messages")
        .update({
          delivered: true
        })
        .in("id", ids);

      if (updateError) throw updateError;
    }

    res.json({
      messages: output
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Failed to poll messages"
    });
  }
});

module.exports = app;
