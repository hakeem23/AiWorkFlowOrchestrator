import email from '../../templates/email-replies.json?raw'
import jira from '../../templates/jira-ticket.json?raw'

/** Workflows to start from. Each file has the same format as an export. */
export const TEMPLATES: { id: string; name: string; about: string; text: string }[] = [
  {
    id: 'jira-ticket',
    name: 'Jira ticket',
    about: 'Reads a ticket, plans the work and waits for your OK. Then it writes the code on a separate branch, reviews it, and updates the ticket.',
    text: jira
  },
  {
    id: 'email-replies',
    name: 'Email replies',
    about: 'Looks for new emails in Gmail, drafts the replies, and shows you each one before it is sent. You can start it yourself or on a schedule.',
    text: email
  }
]
