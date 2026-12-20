import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { hasPublishedAiReceipt } from '../../../../pipeline/src/lib/aiDelivery';
import { todayCst } from '../../../../pipeline/src/lib/time';

/**
 * 模式配置 — 现在统一读 pipeline `issues` 表，按 channel 区分。
 */
const MODES = {
  ai: {
    campaignId: 6,
    channel: 'ai',
    displayName: 'AI',
    senderName: '[AI]News',
    timeRestriction: null,
  },
  snow: {
    campaignId: 10,
    channel: 'snow',
    displayName: 'Snow',
    senderName: '[Snow]News',
    timeRestriction: null,
  },
} as const;

/**
 * 获取 Brevo Campaign 的收件人列表
 */
async function getCampaignRecipients(campaignId: number, apiKey: string) {
  const campaignUrl = `https://api.brevo.com/v3/emailCampaigns/${campaignId}`;
  
  try {
    const response = await fetch(campaignUrl, {
      method: 'GET',
      headers: {
        'api-key': apiKey,
      },
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`Failed to get campaign: ${response.status} - ${errorText}`);
    }

    const campaignData = await response.json();
    
    // Campaign 通常包含 listIds，我们需要从列表中获取联系人
    const listIds = campaignData.recipients?.lists || [];
    
    if (listIds.length === 0) {
      throw new Error('Campaign has no recipient lists');
    }

    // 获取所有列表中的联系人
    const allContacts: Array<{ email: string; attributes?: Record<string, string> }> = [];
    
    for (const listId of listIds) {
      const contacts = await getListContacts(listId, apiKey);
      allContacts.push(...contacts);
    }

    // 去重（基于邮箱）
    const uniqueContacts = Array.from(
      new Map(allContacts.map(contact => [contact.email, contact])).values()
    );

    return uniqueContacts;
  } catch (error) {
    console.error('Error getting campaign recipients:', error);
    throw error;
  }
}

/**
 * 获取列表中的所有联系人
 */
async function getListContacts(listId: number, apiKey: string) {
  const contactsUrl = `https://api.brevo.com/v3/contacts/lists/${listId}/contacts`;
  
  try {
    const contacts: Array<{ email: string; attributes?: Record<string, string> }> = [];
    let offset = 0;
    const limit = 50; // 每次获取 50 个联系人
    
    while (true) {
      const response = await fetch(`${contactsUrl}?limit=${limit}&offset=${offset}`, {
        method: 'GET',
        headers: {
          'api-key': apiKey,
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to get contacts: ${response.status} - ${errorText}`);
      }

      const data = await response.json();
      const listContacts = data.contacts || [];
      
      if (listContacts.length === 0) {
        break;
      }

      // 提取邮箱和属性
      for (const contact of listContacts) {
        if (contact.email) {
          contacts.push({
            email: contact.email,
            attributes: contact.attributes || {},
          });
        }
      }

      offset += limit;
      
      // 如果没有更多数据，退出循环
      if (listContacts.length < limit) {
        break;
      }
    }

    return contacts;
  } catch (error) {
    console.error(`Error getting contacts from list ${listId}:`, error);
    throw error;
  }
}

/**
 * 从 Supabase issues 表获取要发送的内容
 * @param channel - 'ai' 或 'snow'
 * @param issueId - AI 必须指定已认领期次；Snow 可选择最新未投递的中文期次
 */
async function getIssueForDelivery(channel: string, issueId?: number) {
  // Recheck at the transport boundary, including callers outside the dashboard.
  // The AI transport must never choose a different issue on its own.
  if (channel === 'ai') {
    if (!Number.isSafeInteger(issueId) || !issueId || issueId < 1) {
      throw new Error('An exact AI issue ID is required');
    }
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error('AI delivery verification is not configured');
    const db = createClient(url, key, { auth: { persistSession: false } });
    const lockExpiry = new Date(Date.now() - 5 * 60_000).toISOString();
    const { data, error } = await db.from('issues')
      .select('id, title, content_html, published_at, lang, channel, pre_publish_id')
      .eq('id', issueId).eq('channel', 'ai').eq('lang', 'zh_CN').eq('delivered', false)
      .gte('published_at', todayCst().isoStart).gte('delivering_at', lockExpiry).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || !await hasPublishedAiReceipt(db, data.pre_publish_id)) {
      throw new Error('AI issue is not eligible for delivery');
    }
    return data;
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Supabase 环境变量未配置: NEXT_PUBLIC_SUPABASE_URL 和 NEXT_PUBLIC_SUPABASE_ANON_KEY');
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey);

  if (issueId != null) {
    const { data, error } = await supabase
      .from('issues')
      .select('id, title, content_html, published_at, lang, channel')
      .eq('id', issueId)
      .eq('channel', channel)
      .eq('lang', 'zh_CN')
      .maybeSingle();
    if (error) throw new Error(`Failed to fetch issue ${issueId}: ${error.message}`);
    if (!data) throw new Error(`Issue ${issueId} not found in channel ${channel} (lang=zh_CN). 仅支持 zh_CN deliver。`);
    return data;
  }

  const { data, error } = await supabase
    .from('issues')
    .select('id, title, content_html, published_at, lang, channel')
    .eq('channel', channel)
    .eq('lang', 'zh_CN')
    .eq('delivered', false)
    .order('published_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(`Failed to fetch latest content: ${error.message}`);
  if (!data) throw new Error(`未找到 channel=${channel} 且 lang=zh_CN 且 delivered=false 的 issue`);
  return data;
}

/**
 * 通过 Brevo Transactional Email API 发送邮件
 */
async function sendTransactionalEmail(
  recipients: Array<{ email: string; attributes?: Record<string, string> }>,
  subject: string,
  htmlContent: string,
  textContent: string | undefined,
  senderEmail: string,
  senderName: string,
  apiKey: string
) {
  const sendEmailUrl = 'https://api.brevo.com/v3/smtp/email';
  
  const results = {
    success: 0,
    failed: 0,
    errors: [] as Array<{ email: string; error: string }>,
    messageIds: [] as Array<{ email: string; messageId: string }>,
  };

  // 为每个收件人发送个性化邮件
  for (const recipient of recipients) {
    try {
      // 替换邮件内容中的占位符（如 {{FIRSTNAME}}, {{LASTNAME}} 等）
      let personalizedHtml = htmlContent;
      let personalizedText = textContent || '';
      let personalizedSubject = subject;

      if (recipient.attributes) {
        const placeholders: Record<string, string> = {
          '{{FIRSTNAME}}': recipient.attributes.FIRSTNAME || '',
          '{{LASTNAME}}': recipient.attributes.LASTNAME || '',
          '{{EMAIL}}': recipient.email,
        };

        // 替换 HTML 内容中的占位符
        for (const [placeholder, value] of Object.entries(placeholders)) {
          personalizedHtml = personalizedHtml.replace(new RegExp(placeholder, 'g'), value);
          personalizedText = personalizedText.replace(new RegExp(placeholder, 'g'), value);
          personalizedSubject = personalizedSubject.replace(new RegExp(placeholder, 'g'), value);
        }
      }

      const emailBody = {
        sender: {
          email: senderEmail,
          name: senderName,
        },
        to: [
          {
            email: recipient.email,
            name: recipient.attributes?.FIRSTNAME 
              ? `${recipient.attributes.FIRSTNAME} ${recipient.attributes.LASTNAME || ''}`.trim()
              : recipient.email,
          },
        ],
        subject: personalizedSubject,
        htmlContent: personalizedHtml,
        ...(personalizedText && { textContent: personalizedText }),
      };

      const response = await fetch(sendEmailUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'api-key': apiKey,
        },
        body: JSON.stringify(emailBody),
      });

      // 先获取响应文本，然后尝试解析 JSON
      const responseText = await response.text();
      let responseData: { messageId?: string; message?: string } = {};
      
      try {
        responseData = responseText ? JSON.parse(responseText) : {};
      } catch {
        console.error(`Failed to parse response for ${recipient.email}:`, responseText);
      }

      if (!response.ok) {
        const errorMsg = responseData.message || responseText || `HTTP ${response.status}`;
        console.error(`Failed to send email to ${recipient.email}:`, {
          status: response.status,
          statusText: response.statusText,
          error: errorMsg,
          responseData,
        });
        throw new Error(errorMsg);
      }

      // 记录成功发送的详细信息
      const messageId = responseData.messageId;
      console.log(`✅ Email sent successfully to ${recipient.email}:`, {
        messageId,
        response: responseData,
      });

      if (messageId) {
        results.messageIds.push({
          email: recipient.email,
          messageId: String(messageId),
        });
      }

      results.success++;
      
      // 添加小延迟避免 API 速率限制
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch (error) {
      results.failed++;
      const errorMessage = error instanceof Error ? error.message : 'Unknown error';
      results.errors.push({
        email: recipient.email,
        error: errorMessage,
      });
      console.error(`Failed to send email to ${recipient.email}:`, errorMessage);
    }
  }

  return results;
}

/**
 * 时间限制配置类型
 */
type TimeRestriction = {
  allowedDays: readonly number[] | number[];
  allowedHours: { readonly start: number; readonly end: number } | { start: number; end: number };
} | null;

/**
 * 检查当前时间是否在允许的时间范围内
 * @param timeRestriction - 时间限制配置
 * @returns { allowed: boolean, reason: string | null }
 */
function checkTimeRestriction(timeRestriction: TimeRestriction) {
  // 如果没有时间限制，允许执行
  if (!timeRestriction) {
    return { allowed: true, reason: null };
  }

  const now = new Date();
  const currentDay = now.getDay(); // 0=周日, 1=周一, ..., 6=周六
  const currentHour = now.getHours();
  const currentMinute = now.getMinutes();

  // 检查星期几
  if (timeRestriction.allowedDays && !timeRestriction.allowedDays.includes(currentDay)) {
    const dayNames = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    const allowedDayNames = timeRestriction.allowedDays.map((d: number) => dayNames[d]).join('、');
    return {
      allowed: false,
      reason: `当前是${dayNames[currentDay]}，只允许在${allowedDayNames}执行`,
    };
  }

  // 检查时间段
  if (timeRestriction.allowedHours) {
    const { start, end } = timeRestriction.allowedHours;
    const currentTime = currentHour * 60 + currentMinute; // 转换为分钟数
    const startTime = start * 60;
    const endTime = end * 60;

    if (currentTime < startTime || currentTime >= endTime) {
      return {
        allowed: false,
        reason: `当前时间是 ${String(currentHour).padStart(2, '0')}:${String(currentMinute).padStart(2, '0')}，只允许在 ${String(start).padStart(2, '0')}:00-${String(end).padStart(2, '0')}:59 之间执行`,
      };
    }
  }

  return { allowed: true, reason: null };
}

/**
 * 执行单个模式的邮件发送任务
 * @param mode - 模式名称（ai 或 snow）
 */
async function executeMode(mode: keyof typeof MODES, issueId?: number) {
  const modeConfig = MODES[mode];
  const { campaignId, channel, displayName, senderName: defaultSenderName, timeRestriction } = modeConfig;

  // 检查时间限制
  const timeCheck = checkTimeRestriction(timeRestriction);
  if (!timeCheck.allowed) {
    return {
      mode,
      success: false,
      skipped: true,
      reason: timeCheck.reason,
    };
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`📧 开始发送最新的 ${displayName} 新闻给邮件订阅者...`);
  console.log(`${'='.repeat(60)}`);
  console.log(`📋 模式: ${mode}`);
  console.log(`📋 Campaign ID: ${campaignId}`);
  console.log(`📋 Channel: ${channel}`);
  if (issueId != null) console.log(`📋 Issue ID: ${issueId}`);
  console.log();

  // 检查环境变量
  const brevoApiKey = process.env.BREVO_API_KEY;
  if (!brevoApiKey) {
    throw new Error('未找到 BREVO_API_KEY 环境变量');
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('未找到 Supabase 环境变量');
  }

  // 1. 获取要发送的 issue
  console.log(`📰 正在从 issues 表 (channel=${channel}) 获取内容...`);
  const issue = await getIssueForDelivery(channel, issueId);
  console.log('✅ 获取到 issue:');
  console.log(`   ID: ${issue.id}`);
  console.log(`   标题: ${issue.title}`);
  console.log(`   发布时间: ${issue.published_at}`);
  console.log(`   内容长度: ${issue.content_html?.length || 0} 字符\n`);

  if (!issue.title || !issue.content_html) {
    throw new Error('Issue 缺少标题或内容');
  }

  // 2. 获取订阅者邮件列表
  console.log(`📬 正在获取 Campaign ${campaignId} 的订阅者邮件列表...`);
  const recipients = await getCampaignRecipients(campaignId, brevoApiKey);
  console.log(`✅ 找到 ${recipients.length} 个订阅者\n`);

  if (recipients.length === 0) {
    throw new Error('未找到订阅者');
  }

  // 3. 发送邮件
  console.log('📤 开始发送邮件...\n');
  const senderEmail = process.env.BREVO_SENDER_EMAIL;
  if (!senderEmail) {
    throw new Error('未找到 BREVO_SENDER_EMAIL 环境变量');
  }
  const senderName = process.env.BREVO_SENDER_NAME || defaultSenderName;

  const sendResults = await sendTransactionalEmail(
    recipients,
    issue.title,
    issue.content_html,
    undefined,
    senderEmail,
    senderName,
    brevoApiKey
  );

  // 4. 输出结果
  console.log('\n📊 发送结果汇总:');
  console.log(`   总收件人数: ${recipients.length}`);
  console.log(`   ✅ 成功发送: ${sendResults.success}`);
  console.log(`   ❌ 发送失败: ${sendResults.failed}`);

  if (sendResults.errors.length > 0) {
    console.log('\n❌ 发送失败的邮箱:');
    sendResults.errors.forEach((err) => {
      console.log(`   - ${err.email}: ${err.error}`);
    });
  }

  if (sendResults.messageIds.length > 0) {
    console.log(`\n📝 成功发送的邮件 ID (前10个):`);
    sendResults.messageIds.slice(0, 10).forEach((item) => {
      console.log(`   - ${item.email}: ${item.messageId}`);
    });
    if (sendResults.messageIds.length > 10) {
      console.log(`   ... 还有 ${sendResults.messageIds.length - 10} 个`);
    }
  }

  console.log(`\n✅ ${displayName} 模式邮件发送任务完成！`);
  console.log(`   注: delivered 状态由调用方 (admin/deliver 或 pipeline deliver step) 维护`);

  return {
    mode,
    success: true,
    results: sendResults,
    latestContent: {
      title: issue.title,
      createdAt: issue.published_at,
    },
  };
}

/**
 * GET 或 POST 请求处理
 * 支持通过查询参数 type 选择模式（ai 或 snow）
 * 必须显式指定一个模式；AI 须由调用方先认领当天的期次。
 */
export async function GET(request: NextRequest) {
  return handleRequest(request);
}

export async function POST(request: NextRequest) {
  return handleRequest(request);
}

async function handleRequest(request: NextRequest) {
  try {
    console.log('🚀 邮件发送 API 启动\n');

    // 检查环境变量
    const brevoApiKey = process.env.BREVO_API_KEY;
    if (!brevoApiKey) {
      console.error('❌ 错误: 未找到 BREVO_API_KEY 环境变量');
      return NextResponse.json(
        { error: 'BREVO_API_KEY is not configured' },
        { status: 500 }
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseAnonKey) {
      console.error('❌ 错误: 未找到 Supabase 环境变量');
      return NextResponse.json(
        { error: 'Supabase environment variables are not configured' },
        { status: 500 }
      );
    }

    // 获取 type 参数，支持通过查询参数或请求体传递
    const searchParams = request.nextUrl.searchParams;
    let typeArg: string | null = null;
    let issueIdArg: number | undefined;

    if (searchParams.has('type')) {
      typeArg = searchParams.get('type')?.toLowerCase() || null;
    } else if (request.method === 'POST') {
      try {
        const body = await request.json();
        typeArg = body.type?.toLowerCase() || null;
        if (body.issue_id != null) {
          const n = Number(body.issue_id);
          if (Number.isFinite(n)) issueIdArg = n;
        }
      } catch {
        // 如果解析失败，使用默认值
      }
    }
    if (issueIdArg == null && searchParams.has('issue_id')) {
      const n = Number(searchParams.get('issue_id'));
      if (Number.isFinite(n)) issueIdArg = n;
    }

    // Never fan out: a retry of an AI refusal must not resend Snow.
    if (typeArg !== 'ai' && typeArg !== 'snow') {
      return NextResponse.json({ success: false, error: 'Specify one type: ai or snow' }, { status: 400 });
    }
    if (typeArg === 'ai' && (!Number.isSafeInteger(issueIdArg) || !issueIdArg || issueIdArg < 1)) {
      return NextResponse.json({ success: false, error: 'An exact AI issue ID is required' }, { status: 400 });
    }

    // Older callers interpret any 2xx as delivered. Never acknowledge an
    // eligibility/configuration refusal, skip, or zero-recipient send as 2xx.
    const result = await executeMode(typeArg, issueIdArg);
    const sent = result.results?.success ?? 0;
    const failed = result.results?.failed ?? 0;
    const success = result.success && sent > 0;
    const skipped = result.skipped ?? false;
    // Partial delivery is not retried as a whole campaign: that would duplicate
    // successful sends. Keep the per-recipient evidence for manual reconciliation.
    return NextResponse.json({
      success,
      totalModes: 1,
      successCount: success ? 1 : 0,
      skippedCount: skipped ? 1 : 0,
      results: [{
        mode: typeArg,
        displayName: MODES[typeArg].displayName,
        success,
        skipped,
        reason: result.reason,
        totalRecipients: sent + failed,
        successCount: sent,
        failedCount: failed,
        latestContent: result.latestContent,
        messageIds: result.results?.messageIds.slice(0, 10),
        errors: result.results?.errors,
      }],
    }, { status: success ? 200 : skipped ? 409 : 502 });
  } catch (error) {
    console.error('\n❌ 执行失败:', error);
    
    const errorMessage = error instanceof Error 
      ? error.message 
      : 'An unexpected error occurred';
    
    return NextResponse.json(
      {
        success: false,
        error: 'Failed to send news',
        message: errorMessage,
      },
      { status: 500 }
    );
  }
}

