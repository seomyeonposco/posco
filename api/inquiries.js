import fs from "fs";
import path from "path";

const INQUIRIES_PATH = "data/inquiries.json";
const ALLOWED_DEAL_TYPES = ["매매", "전세", "월세"];
const ALLOWED_STATUSES = ["접수대기", "상담완료"];

function getRepoConfig() {
  try {
    const raw = fs.readFileSync(path.join(process.cwd(), "config", "git_config.json"), "utf8");
    const parsed = JSON.parse(raw);
    return {
      owner: String(parsed.github_owner || "seomyeonposco").trim(),
      repo: String(parsed.github_repo || "posco").trim()
    };
  } catch (e) {
    return { owner: "seomyeonposco", repo: "posco" };
  }
}

function getKstTimestamp() {
  const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 16).replace("T", " ");
}

function parseBody(req) {
  if (!req.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch (e) {
      return {};
    }
  }
  return req.body;
}

async function readInquiriesFile(owner, repo, token) {
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${INQUIRIES_PATH}?ref=main&t=${Date.now()}`;
  const res = await fetch(apiUrl, {
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github.v3+json"
    },
    cache: "no-store"
  });

  if (res.status === 404) {
    return { inquiries: [], sha: null };
  }
  if (!res.ok) {
    let msg = res.statusText;
    try {
      const j = await res.json();
      if (j && j.message) msg = j.message;
    } catch (e) { }
    throw new Error(`저장소 조회 실패: ${msg} (${res.status})`);
  }

  const data = await res.json();
  const decoded = data && data.content ? Buffer.from(data.content, "base64").toString("utf8") : "[]";
  const parsed = JSON.parse(decoded);
  return {
    inquiries: Array.isArray(parsed) ? parsed : [],
    sha: data.sha || null
  };
}

async function writeInquiriesFile(owner, repo, token, inquiries, sha, message) {
  const apiUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${INQUIRIES_PATH}`;
  const content = Buffer.from(JSON.stringify(inquiries, null, 2), "utf8").toString("base64");
  const payload = { message, content };
  if (sha) payload.sha = sha;

  return fetch(apiUrl, {
    method: "PUT",
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/vnd.github.v3+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(payload)
  });
}

async function mutateInquiries(owner, repo, token, mutator, commitMessage) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { inquiries, sha } = await readInquiriesFile(owner, repo, token);
    const result = mutator(inquiries);
    const nextInquiries = result.nextInquiries;
    const putRes = await writeInquiriesFile(owner, repo, token, nextInquiries, sha, commitMessage);

    if (putRes.ok) {
      return { inquiries: nextInquiries, item: result.item || null };
    }
    if (putRes.status === 409 && attempt === 0) {
      continue;
    }
    let msg = putRes.statusText;
    try {
      const j = await putRes.json();
      if (j && j.message) msg = j.message;
    } catch (e) { }
    throw new Error(`저장 실패: ${msg} (${putRes.status})`);
  }
  throw new Error("동시 요청 처리 중 충돌이 발생했습니다. 다시 시도해 주세요.");
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-admin-password");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const token = (process.env.GITHUB_TOKEN || "").replace(/\s+/g, "");
  const adminPassword = (process.env.ADMIN_PASSWORD || "seomyeonposco").trim();
  const { owner, repo } = getRepoConfig();

  if (!token) {
    return res.status(500).json({ error: "서버에 GITHUB_TOKEN 환경변수가 설정되지 않았습니다." });
  }

  try {
    if (req.method === "POST") {
      const body = parseBody(req);
      const phone = String(body.phone || "").trim().slice(0, 40);
      const dealType = ALLOWED_DEAL_TYPES.includes(String(body.dealType || "").trim())
        ? String(body.dealType).trim()
        : "매매";
      const memo = String(body.memo || "").trim().slice(0, 1000);

      if (body.privacyAgreed !== true) {
        return res.status(400).json({ error: "개인정보 수집·이용에 동의해 주세요." });
      }
      if (!phone || phone.replace(/\D/g, "").length < 7) {
        return res.status(400).json({ error: "올바른 연락처를 입력해 주세요." });
      }

      const timestamp = getKstTimestamp();
      const newInquiry = {
        id: `inq-${Date.now()}-${Math.floor(1000 + Math.random() * 9000)}`,
        dealType,
        phone,
        memo,
        privacyAgreed: true,
        privacyAgreedAt: timestamp,
        status: "접수대기",
        createdAt: timestamp
      };

      await mutateInquiries(
        owner,
        repo,
        token,
        (current) => ({
          nextInquiries: [newInquiry, ...current],
          item: newInquiry
        }),
        `feat: add property inquiry ${newInquiry.id}`
      );

      return res.status(200).json({ ok: true, inquiry: newInquiry });
    }

    const reqPass = String(req.headers["x-admin-password"] || "").trim();
    if (!reqPass || reqPass !== adminPassword) {
      return res.status(401).json({ error: "관리자 인증이 필요합니다." });
    }

    if (req.method === "GET") {
      const { inquiries } = await readInquiriesFile(owner, repo, token);
      return res.status(200).json({ inquiries });
    }

    if (req.method === "PATCH") {
      const body = parseBody(req);
      const id = String(body.id || "").trim();
      const status = String(body.status || "").trim();
      if (!id || !ALLOWED_STATUSES.includes(status)) {
        return res.status(400).json({ error: "잘못된 상태 변경 요청입니다." });
      }

      const out = await mutateInquiries(
        owner,
        repo,
        token,
        (current) => {
          const next = current.map((item) => (String(item.id) === id ? { ...item, status } : item));
          return { nextInquiries: next };
        },
        `chore: update inquiry status ${id}`
      );
      return res.status(200).json({ ok: true, inquiries: out.inquiries });
    }

    if (req.method === "DELETE") {
      const body = parseBody(req);
      const id = String(body.id || (req.query && req.query.id) || "").trim();
      if (!id) {
        return res.status(400).json({ error: "삭제할 접수 ID가 필요합니다." });
      }

      const out = await mutateInquiries(
        owner,
        repo,
        token,
        (current) => ({
          nextInquiries: current.filter((item) => String(item.id) !== id)
        }),
        `chore: delete inquiry ${id}`
      );
      return res.status(200).json({ ok: true, inquiries: out.inquiries });
    }

    return res.status(405).json({ error: "허용되지 않은 요청 방식입니다." });
  } catch (err) {
    return res.status(500).json({ error: err.message || "서버 처리 중 오류가 발생했습니다." });
  }
}
