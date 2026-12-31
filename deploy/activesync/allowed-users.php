<?php
// Runs before every request: only the addresses in ALLOWED_USERS get as far as Z-Push.
$allowed = array_filter(array_map('trim', explode(',', strtolower((string) getenv('ALLOWED_USERS')))));
$user = strtolower(trim($_SERVER['PHP_AUTH_USER'] ?? ''));
if (!in_array($user, $allowed, true)) {
	header('WWW-Authenticate: Basic realm="ActiveSync"');
	http_response_code(401);
	exit;
}
