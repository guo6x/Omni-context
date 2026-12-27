use anyhow::Result;
use arboard::Clipboard;
use serde::{Deserialize, Serialize};

fn open_clipboard() -> Result<Clipboard> {
    anyhow::ensure!(
        !crate::low_resource_evaluation_enabled(
            std::env::var("OMNI_EVALUATION_MODE").ok().as_deref()
        ),
        "physical clipboard access disabled in evaluation mode"
    );
    Clipboard::new().map_err(|e| anyhow::anyhow!("无法访问剪贴板: {}", e))
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ClipboardContent {
    pub text: Option<String>,
    pub has_image: bool,
    pub image_size: Option<(usize, usize)>,
}

pub async fn get_clipboard_content() -> Result<Option<String>> {
    let mut clipboard = open_clipboard()?;

    match clipboard.get_text() {
        Ok(text) => {
            println!("[Clipboard] 获取文本内容: {} 字符", text.len());
            Ok(Some(text))
        }
        Err(e) => {
            println!("[Clipboard] 无文本内容或读取失败: {}", e);
            Ok(None)
        }
    }
}

pub async fn get_clipboard_detailed() -> Result<ClipboardContent> {
    let mut clipboard = open_clipboard()?;

    let text = match clipboard.get_text() {
        Ok(t) => {
            println!("[Clipboard] 获取文本内容: {} 字符", t.len());
            Some(t)
        }
        Err(_) => None,
    };

    let has_image = match clipboard.get_image() {
        Ok(img) => {
            println!("[Clipboard] 检测到图片: {}x{}", img.width, img.height);
            true
        }
        Err(_) => false,
    };

    let image_size = if has_image {
        match clipboard.get_image() {
            Ok(img) => Some((img.width, img.height)),
            Err(_) => None,
        }
    } else {
        None
    };

    Ok(ClipboardContent {
        text,
        has_image,
        image_size,
    })
}

pub async fn set_clipboard_text(text: String) -> Result<()> {
    let mut clipboard = open_clipboard()?;

    clipboard
        .set_text(&text)
        .map_err(|e| anyhow::anyhow!("设置剪贴板文本失败: {}", e))?;

    println!("[Clipboard] 设置文本内容: {} 字符", text.len());

    Ok(())
}

pub async fn clear_clipboard() -> Result<()> {
    let mut clipboard = open_clipboard()?;

    clipboard
        .set_text("")
        .map_err(|e| anyhow::anyhow!("清空剪贴板失败: {}", e))?;

    println!("[Clipboard] 剪贴板已清空");

    Ok(())
}
