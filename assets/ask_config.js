(function (global) {
  "use strict";

  // 金鑰請用 tools/encode_key.py 混淆後填入，不要寫明文。
  // 四個欄位都留空時，問答頁仍會顯示策略訊號與行情，AI 判斷尚未啟用。
  global.SIGNAL_DESK_ASK_CONFIG = {
    ARKA_API_KEY: "",
    NVIDIA_API_KEY: "",
    ZAI_API_KEY: "",
    OPENROUTER_API_KEY: "",
  };
})(window);
