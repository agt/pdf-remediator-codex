export default function AppLayout({ children }: { children: React.ReactNode }) {
	return (
    <html>
      <body>
        {children}
      </body>
    </html>
  )
}
