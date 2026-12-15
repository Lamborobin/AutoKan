# Security checklist

- Every call checks on the server who the user is and what they may do.
- A user can't reach someone else's data by changing an id.
- All input is checked on the server, also what the page already checks.
- Database queries never build on raw input (SQL injection).
- Text from users is shown as text, never run as code (XSS).
- Login and other sensitive or expensive calls have a limit on how often they can be made (throttling).
- Passwords, keys and tokens are never in the code, the logs or a response.
- Errors never show internal details, such as queries or file paths.
- A response contains only what the user needs.
- Uploaded files are checked for type and size.
