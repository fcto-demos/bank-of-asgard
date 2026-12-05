// The page the customer lands on after the consent screen, in the popup the web app opened.
// It reports the outcome to the app (only to `appOrigin`, never to `*`) and closes itself. The
// messages are this service's own text; they are still escaped for both HTML and the script.

isolated function consentPage(ConsentPageResult result) returns string {
    ConsentMessage message = {'type: "digest_consent_done", ok: result.ok, message: result.message};
    string messageJson = re `<`.replaceAll(message.toJsonString(), "\\u003c");
    string originJson = re `<`.replaceAll(appOrigin.toJsonString(), "\\u003c");
    string heading = result.ok ? "Daily digest set up" : "Daily digest not set up";
    return string `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${heading}</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 3rem auto; max-width: 28rem; padding: 0 1rem; color: #1d2433; }
  h1 { font-size: 1.25rem; }
  p { line-height: 1.5; }
</style>
</head>
<body>
<h1>${heading}</h1>
<p>${escapeHtml(result.message)}</p>
<p>You can close this window.</p>
<script>
  (function () {
    var message = ${messageJson};
    if (window.opener) {
      window.opener.postMessage(message, ${originJson});
      setTimeout(function () { window.close(); }, 1500);
    }
  })();
</script>
</body>
</html>`;
}

type ConsentMessage record {|
    string 'type;
    boolean ok;
    string message;
|};

isolated function escapeHtml(string text) returns string {
    string escaped = re `&`.replaceAll(text, "&amp;");
    escaped = re `<`.replaceAll(escaped, "&lt;");
    escaped = re `>`.replaceAll(escaped, "&gt;");
    escaped = re `"`.replaceAll(escaped, "&quot;");
    return re `'`.replaceAll(escaped, "&#39;");
}
